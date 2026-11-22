#![forbid(unsafe_code)]

use std::collections::HashMap;
use std::path::PathBuf;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use base64::{Engine as _, engine::general_purpose::STANDARD as BASE64};
use nonempty::NonEmpty;
use rand::RngCore as _;
use serde::Deserialize;
use serde_json::{Value, json};
use sha2::{Digest as _, Sha256};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};
use zcash_address::{ConversionError, ZcashAddress};
use zcash_client_backend::zip321::{Payment, TransactionRequest};
use zcash_keys::address::Address;
use zcash_keys::encoding::encode_payment_address_p;
use zcash_keys::keys::{Era, UnifiedSpendingKey, sapling};
use zcash_protocol::consensus::{
    BlockHeight, NetworkConstants as _, NetworkUpgrade, Parameters as _,
};
use zcash_protocol::memo::MemoBytes;
use zcash_protocol::value::Zatoshis;
use zcash_protocol::{PoolType, TxId};
use zeroize::{Zeroize as _, Zeroizing};
use zingo_status::confirmation_status::ConfirmationStatus;
use zingolib::config::{ChainType, ClientConfig, WalletConfig};
use zingolib::data::proposal::{total_fee, total_payment_amount};
use zingolib::lightclient::LightClient;
use zingolib::netutils::lightwallet_protocol::TxFilter;
use zingolib::netutils::{Indexer, grpc_indexer_via_socks5};
use zingolib::utils::conversion::txid_from_hex_encoded_str;
use zingolib::wallet::keys::unified::ReceiverSelection;
use zingolib::wallet::summary::data::{
    SelfSendValueTransfer, SentValueTransfer, ValueTransferKind,
};
use zingolib::wallet::{TransparentAddressDiscovery, WalletSettings};
use zingolib::wallet::error::ProposeSendError;
use zip32::{AccountId, DiversifierIndex};

const ENGINE_COMMIT: &str = "aa7e8e861de76c388f23fcf4acb96a6fc8a5ce5a";
const ENGINE_VERSION: &str = "5.0.0";
const PROTOCOL_VERSION: u32 = 1;
const MAX_FRAME_BYTES: usize = 512 * 1024 * 1024;
const MAX_STATE_BYTES: usize = 384 * 1024 * 1024;
const MAX_MEMO_BYTES: usize = 512;
const MAX_ADDRESS_INDEX: u32 = 10_000;
const TRANSACTION_SCAN_REORG_MARGIN: u32 = 100;
const INDEXER_QUERY_TIMEOUT: Duration = Duration::from_secs(30);

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Network {
    Mainnet,
}

impl Network {
    fn parse(value: &str) -> Result<Self, SidecarError> {
        match value {
            "zcash-mainnet" => Ok(Self::Mainnet),
            _ => Err(SidecarError::new(
                "invalid_request",
                "Unsupported Zcash network",
            )),
        }
    }

    fn id(self) -> &'static str {
        "zcash-mainnet"
    }

    fn chain_type(self) -> ChainType {
        ChainType::Mainnet
    }

    fn indexer(self) -> &'static str {
        "https://zec.rocks:443"
    }

    fn broadcast_enabled(self) -> bool {
        true
    }
}

#[derive(Debug)]
struct SidecarError {
    code: &'static str,
    message: String,
}

impl SidecarError {
    fn new(code: &'static str, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
        }
    }

    fn operation(label: &str, error: impl std::fmt::Display) -> Self {
        Self::new("native_error", format!("{label}: {error}"))
    }
}

#[derive(Deserialize)]
struct Request {
    id: String,
    method: String,
    #[serde(default)]
    params: Value,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct OpenParams {
    network_id: String,
    seed_base64: String,
    account_index: u32,
    indexer_uri: String,
    socks5_address: String,
    wallet_state_base64: Option<String>,
    birthday_height: Option<u32>,
    scan_transaction_id: Option<String>,
    allow_birthday_migration: bool,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ValidateParams {
    network_id: String,
    address: String,
    receiver_policy: Option<String>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct HistoryParams {
    offset: usize,
    limit: usize,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ReceiveParams {
    address_index: u32,
    receiver_policy: Option<String>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct DeriveAddressParams {
    network_id: String,
    seed_base64: String,
    account_index: u32,
    address_index: u32,
    receiver_policy: Option<String>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum ReceivePolicy {
    Ironwood,
    Sapling,
}

impl ReceivePolicy {
    fn parse(value: Option<&str>) -> Result<Self, SidecarError> {
        match value {
            None | Some("ironwood") => Ok(Self::Ironwood),
            Some("sapling") => Ok(Self::Sapling),
            Some(_) => Err(SidecarError::new(
                "invalid_request",
                "Unsupported Zcash receive policy",
            )),
        }
    }

    fn label(self) -> &'static str {
        match self {
            Self::Ironwood => "ironwood",
            Self::Sapling => "sapling",
        }
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct PrepareParams {
    to: String,
    amount_atomic: String,
    memo: Option<String>,
    memo_to: Option<String>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct PrepareShieldParams {}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct PrepareTransparentParams {
    to: String,
    amount_atomic: String,
    memo: Option<String>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct PrepareUnshieldParams {}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct PreparedTokenParams {
    token_base64: String,
    expected_transaction_id: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ReloadParams {
    wallet_state_base64: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct CommitParams {
    expected_state_sha256: String,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum PreparedState {
    Prepared,
    Finalized,
}

struct PreparedTransaction {
    token: [u8; 32],
    transaction_ids: NonEmpty<zcash_protocol::TxId>,
    transaction_id: String,
    state: PreparedState,
}

impl Drop for PreparedTransaction {
    fn drop(&mut self) {
        self.token.zeroize();
    }
}

struct WalletSession {
    client: LightClient,
    network: Network,
    primary_address: String,
    indexer_uri: http::Uri,
    socks5_address: String,
    checkpoint: Vec<u8>,
    pending_state: Option<Vec<u8>>,
    prepared: Option<PreparedTransaction>,
}

struct TransactionScanTarget {
    birthday: u32,
    block_height: BlockHeight,
    transaction_id: TxId,
}

impl Drop for WalletSession {
    fn drop(&mut self) {
        self.checkpoint.zeroize();
        if let Some(pending) = self.pending_state.as_mut() {
            pending.zeroize();
        }
    }
}

struct HistoryAggregate {
    transaction_id: String,
    status: &'static str,
    direction: &'static str,
    amount_atomic: u64,
    counterparty: Option<String>,
    block_reference: u32,
    timestamp_unix: Option<String>,
    fee_atomic: u64,
    pools_sent_from: Vec<String>,
    pools_received: Vec<String>,
}

struct Sidecar {
    session: Option<WalletSession>,
}

fn parse_params<T: for<'de> Deserialize<'de>>(value: Value) -> Result<T, SidecarError> {
    serde_json::from_value(value)
        .map_err(|_| SidecarError::new("invalid_request", "Malformed request parameters"))
}

fn decode_base64(value: &str, maximum: usize, label: &str) -> Result<Vec<u8>, SidecarError> {
    let decoded = BASE64
        .decode(value)
        .map_err(|_| SidecarError::new("invalid_request", format!("Invalid {label}")))?;
    if decoded.is_empty() || decoded.len() > maximum {
        return Err(SidecarError::new(
            "invalid_request",
            format!("Invalid {label} length"),
        ));
    }
    Ok(decoded)
}

fn encode_sensitive(mut value: Vec<u8>) -> String {
    let encoded = BASE64.encode(&value);
    value.zeroize();
    encoded
}

fn parse_amount(value: &str) -> Result<u64, SidecarError> {
    if value.is_empty()
        || value == "0"
        || (value.starts_with('0') && value.len() > 1)
        || !value.bytes().all(|byte| byte.is_ascii_digit())
    {
        return Err(SidecarError::new(
            "invalid_amount",
            "Zcash amount must be a positive integer",
        ));
    }
    let amount = value
        .parse::<u64>()
        .map_err(|_| SidecarError::new("invalid_amount", "Zcash amount is too large"))?;
    Zatoshis::from_u64(amount)
        .map_err(|_| SidecarError::new("invalid_amount", "Zcash amount is outside its range"))?;
    Ok(amount)
}

fn validate_shielded_address(network: Network, address: &str) -> Result<(), SidecarError> {
    if address.len() > 512 {
        return Err(SidecarError::new(
            "invalid_address",
            "Zcash address is too long",
        ));
    }
    let encoded = ZcashAddress::try_from_encoded(address)
        .map_err(|_| SidecarError::new("invalid_address", "Invalid Zcash address"))?;
    let address = encoded
        .convert_if_network::<Address>(network.chain_type().network_type())
        .map_err(|error| match error {
            ConversionError::IncorrectNetwork { .. } => SidecarError::new(
                "invalid_address",
                "Zcash address belongs to another network",
            ),
            _ => SidecarError::new("invalid_address", "Unsupported Zcash address"),
        })?;
    if !address.can_receive_as(PoolType::ORCHARD) && !address.can_receive_as(PoolType::SAPLING) {
        return Err(SidecarError::new(
            "invalid_address",
            "ARX Zcash sends require a shielded Orchard or Sapling recipient",
        ));
    }
    Ok(())
}

fn validate_transparent_address(network: Network, address: &str) -> Result<(), SidecarError> {
    if address.len() > 512 {
        return Err(SidecarError::new(
            "invalid_address",
            "Zcash address is too long",
        ));
    }
    let encoded = ZcashAddress::try_from_encoded(address)
        .map_err(|_| SidecarError::new("invalid_address", "Invalid Zcash address"))?;
    let address = encoded
        .convert_if_network::<Address>(network.chain_type().network_type())
        .map_err(|error| match error {
            ConversionError::IncorrectNetwork { .. } => SidecarError::new(
                "invalid_address",
                "Zcash address belongs to another network",
            ),
            _ => SidecarError::new("invalid_address", "Unsupported Zcash address"),
        })?;
    if !address.can_receive_as(PoolType::TRANSPARENT) {
        return Err(SidecarError::new(
            "invalid_address",
            "This Zcash operation requires a transparent receiver",
        ));
    }
    Ok(())
}

fn timestamp_iso(seconds: u32) -> Option<String> {
    if seconds == 0 {
        return None;
    }
    // The TypeScript host validates and normalizes this Unix-seconds marker.
    Some(seconds.to_string())
}

fn status_name(status: ConfirmationStatus) -> &'static str {
    match status {
        ConfirmationStatus::Confirmed(_) => "confirmed",
        ConfirmationStatus::Failed(_) => "failed",
        ConfirmationStatus::Calculated(_)
        | ConfirmationStatus::Transmitted(_)
        | ConfirmationStatus::Mempool(_) => "pending",
    }
}

fn direction_name(kind: ValueTransferKind) -> &'static str {
    match kind {
        ValueTransferKind::Received => "received",
        ValueTransferKind::Sent(SentValueTransfer::Send) => "sent",
        ValueTransferKind::Sent(SentValueTransfer::SendToSelf(
            SelfSendValueTransfer::Basic
            | SelfSendValueTransfer::Shield
            | SelfSendValueTransfer::MemoToSelf
            | SelfSendValueTransfer::Refund
            | SelfSendValueTransfer::Migration,
        )) => "self",
    }
}

async fn primary_address(client: &LightClient) -> Result<String, SidecarError> {
    let wallet = client.wallet().read().await;
    let address =
        wallet.unified_addresses().values().next().ok_or_else(|| {
            SidecarError::new("verification_failed", "Wallet has no unified address")
        })?;
    Ok(address.encode(&wallet.chain_type()))
}

async fn primary_transparent_address(client: &LightClient) -> Result<String, SidecarError> {
    let wallet = client.wallet().read().await;
    wallet
        .transparent_addresses()
        .values()
        .next()
        .cloned()
        .ok_or_else(|| {
            SidecarError::new(
                "verification_failed",
                "Wallet has no transparent fallback address",
            )
        })
}

async fn receive_address(
    client: &mut LightClient,
    network: Network,
    address_index: u32,
    policy: ReceivePolicy,
) -> Result<String, SidecarError> {
    loop {
        let selected = {
            let wallet = client.wallet().read().await;
            let mut candidates = wallet
                .unified_addresses()
                .iter()
                .filter(|(id, address)| {
                    id.account_id == AccountId::ZERO
                        && match policy {
                            ReceivePolicy::Ironwood => address.has_orchard(),
                            ReceivePolicy::Sapling => address.has_sapling(),
                        }
                })
                .map(|(id, address)| (id.address_index, address.clone()))
                .collect::<Vec<_>>();
            candidates.sort_unstable_by_key(|(index, _)| *index);
            candidates
                .get(address_index as usize)
                .map(|(_, address)| address.clone())
        };
        if let Some(address) = selected {
            return match policy {
                ReceivePolicy::Ironwood => Ok(address.encode(&network.chain_type())),
                ReceivePolicy::Sapling => address
                    .sapling()
                    .map(|receiver| encode_payment_address_p(&network.chain_type(), receiver))
                    .ok_or_else(|| {
                        SidecarError::new(
                            "verification_failed",
                            "Tracked Zcash address omitted its Sapling receiver",
                        )
                    }),
            };
        }
        let selection = match policy {
            ReceivePolicy::Ironwood => ReceiverSelection::orchard_only(),
            ReceivePolicy::Sapling => ReceiverSelection::sapling_only(),
        };
        client
            .generate_unified_address(selection, AccountId::ZERO)
            .await
            .map_err(|error| SidecarError::operation("Zcash address generation failed", error))?;
    }
}

fn derive_sapling_receive_address(
    network: Network,
    seed: &[u8; 64],
    account_index: u32,
    address_index: u32,
) -> Result<String, SidecarError> {
    let account = AccountId::try_from(account_index).map_err(|_| {
        SidecarError::new("invalid_request", "Zcash account index is outside ZIP-32")
    })?;
    // Zingo reserves unified address index zero for the primary Orchard-only
    // receiver. Its first Sapling-only receiver is therefore index one.
    let unified_address_index = address_index
        .checked_add(1)
        .ok_or_else(|| SidecarError::new("invalid_request", "Zcash address index is too large"))?;
    let viewing_key = sapling::spending_key(seed, network.chain_type().coin_type(), account)
        .to_diversifiable_full_viewing_key();
    let mut diversifier_index = DiversifierIndex::new();
    let mut address = None;
    for current in 0..=unified_address_index {
        let (found_index, found_address) =
            viewing_key.find_address(diversifier_index).ok_or_else(|| {
                SidecarError::new(
                    "verification_failed",
                    "Sapling diversifier derivation overflowed",
                )
            })?;
        address = Some(found_address);
        if current < unified_address_index {
            diversifier_index = found_index;
            diversifier_index.increment().map_err(|_| {
                SidecarError::new(
                    "verification_failed",
                    "Sapling diversifier derivation overflowed",
                )
            })?;
        }
    }
    Ok(encode_payment_address_p(
        &network.chain_type(),
        &address.ok_or_else(|| {
            SidecarError::new("verification_failed", "Sapling address derivation failed")
        })?,
    ))
}

fn wallet_config(
    network: Network,
    seed: &[u8; 64],
    account_index: u32,
    birthday: u32,
) -> Result<WalletConfig, SidecarError> {
    let account = AccountId::try_from(account_index).map_err(|_| {
        SidecarError::new("invalid_request", "Zcash account index is outside ZIP-32")
    })?;
    let chain_type = network.chain_type();
    let spending_key = UnifiedSpendingKey::from_seed(&chain_type, seed, account)
        .map_err(|error| SidecarError::operation("Zcash key derivation failed", error))?;
    let sapling_birthday = chain_type
        .activation_height(NetworkUpgrade::Sapling)
        .ok_or_else(|| SidecarError::new("verification_failed", "Sapling is not active"))?;
    if birthday < u32::from(sapling_birthday) {
        return Err(SidecarError::new(
            "invalid_request",
            "Zcash wallet birthday predates Sapling",
        ));
    }
    Ok(WalletConfig::Usk {
        usk: spending_key.to_bytes(Era::Orchard),
        birthday,
        wallet_settings: WalletSettings::default(),
    })
}

fn client_config(
    network: Network,
    wallet_config: WalletConfig,
) -> Result<ClientConfig, SidecarError> {
    ClientConfig::builder()
        .set_chain_type(network.chain_type())
        .set_wallet_dir(PathBuf::from("."))
        .set_wallet_name("arx-memory-wallet.dat".to_string())
        .set_wallet_config(wallet_config)
        .build()
        .map_err(|error| SidecarError::operation("Zcash client configuration failed", error))
}

async fn fresh_client(
    network: Network,
    seed: &[u8; 64],
    account_index: u32,
    birthday: u32,
) -> Result<LightClient, SidecarError> {
    LightClient::new(
        client_config(
            network,
            wallet_config(network, seed, account_index, birthday)?,
        )?,
        true,
    )
    .await
    .map_err(|error| SidecarError::operation("Zcash wallet creation failed", error))
}

fn sapling_birthday(network: Network) -> Result<u32, SidecarError> {
    network
        .chain_type()
        .activation_height(NetworkUpgrade::Sapling)
        .map(u32::from)
        .ok_or_else(|| SidecarError::new("verification_failed", "Sapling is not active"))
}

async fn transaction_scan_target(
    network: Network,
    indexer_uri: &http::Uri,
    socks5_address: &str,
    transaction_id: &str,
) -> Result<TransactionScanTarget, SidecarError> {
    let transaction_id = txid_from_hex_encoded_str(transaction_id).map_err(|_| {
        SidecarError::new("invalid_request", "Zcash scan transaction ID is invalid")
    })?;
    let mut indexer = grpc_indexer_via_socks5(socks5_address, indexer_uri, INDEXER_QUERY_TIMEOUT)
        .await
        .map_err(|error| {
            SidecarError::operation("Proxy-only Zcash transaction lookup failed", error)
        })?;
    let transaction = indexer
        .get_transaction(
            TxFilter {
                block: None,
                index: 0,
                hash: transaction_id.as_ref().to_vec(),
            },
            INDEXER_QUERY_TIMEOUT,
        )
        .await
        .map_err(|error| SidecarError::operation("Zcash transaction lookup failed", error))?;
    if transaction.height == 0 || transaction.height == u64::MAX {
        return Err(SidecarError::new(
            "network_unavailable",
            "The Zcash payout transaction is not confirmed on the main chain",
        ));
    }
    let height = u32::try_from(transaction.height).map_err(|_| {
        SidecarError::new(
            "verification_failed",
            "The Zcash payout height is outside the supported chain range",
        )
    })?;
    Ok(TransactionScanTarget {
        birthday: height
            .saturating_sub(TRANSACTION_SCAN_REORG_MARGIN)
            .max(sapling_birthday(network)?),
        block_height: BlockHeight::from_u32(height),
        transaction_id,
    })
}

fn read_config(network: Network) -> Result<ClientConfig, SidecarError> {
    client_config(network, WalletConfig::Read)
}

async fn snapshot_wallet(client: &LightClient) -> Result<Vec<u8>, SidecarError> {
    let mut wallet = client.wallet().write().await;
    wallet
        .save()
        .map_err(|error| SidecarError::operation("Zcash wallet serialization failed", error))?
        .ok_or_else(|| {
            SidecarError::new(
                "verification_failed",
                "Zcash wallet changed without producing persistent state",
            )
        })
}

async fn snapshot_wallet_or_checkpoint(
    client: &LightClient,
    checkpoint: &[u8],
) -> Result<Vec<u8>, SidecarError> {
    let mut wallet = client.wallet().write().await;
    match wallet
        .save()
        .map_err(|error| SidecarError::operation("Zcash wallet serialization failed", error))?
    {
        Some(state) => Ok(state),
        None if !checkpoint.is_empty() && checkpoint.len() <= MAX_STATE_BYTES => {
            Ok(checkpoint.to_vec())
        }
        None => Err(SidecarError::new(
            "verification_failed",
            "Zcash wallet has no authenticated state checkpoint",
        )),
    }
}

async fn load_wallet(
    network: Network,
    state: Vec<u8>,
    expected_address: &str,
) -> Result<LightClient, SidecarError> {
    let client = LightClient::from_bytes(state, read_config(network)?)
        .await
        .map_err(|error| SidecarError::operation("Encrypted Zcash state is invalid", error))?;
    if primary_address(&client).await? != expected_address {
        return Err(SidecarError::new(
            "verification_failed",
            "Encrypted Zcash state does not belong to this wallet",
        ));
    }
    Ok(client)
}

async fn connect_client(
    client: &mut LightClient,
    indexer_uri: &http::Uri,
    socks5_address: &str,
) -> Result<(), SidecarError> {
    client
        .set_indexer_via_socks5(indexer_uri.clone(), socks5_address)
        .await
        .map_err(|error| {
            SidecarError::operation("Proxy-only Zcash indexer connection failed", error)
        })
}

async fn restore_checkpoint(session: &mut WalletSession) -> Result<(), SidecarError> {
    if let Some(mut pending) = session.pending_state.take() {
        pending.zeroize();
    }
    let mut client = load_wallet(
        session.network,
        session.checkpoint.clone(),
        &session.primary_address,
    )
    .await?;
    connect_client(&mut client, &session.indexer_uri, &session.socks5_address).await?;
    session.client = client;
    session.prepared = None;
    Ok(())
}

fn ensure_committed(session: &WalletSession) -> Result<(), SidecarError> {
    if session.pending_state.is_some() {
        return Err(SidecarError::new(
            "verification_failed",
            "Zcash state must be committed or discarded before another operation",
        ));
    }
    Ok(())
}

fn stage_state(
    session: &mut WalletSession,
    state: Vec<u8>,
) -> Result<(String, String), SidecarError> {
    ensure_committed(session)?;
    let state_sha256 = hex::encode(Sha256::digest(&state));
    let encoded = BASE64.encode(&state);
    session.pending_state = Some(state);
    Ok((encoded, state_sha256))
}

fn commit_state(session: &mut WalletSession, expected_hash: &str) -> Result<(), SidecarError> {
    if expected_hash.len() != 64 || !expected_hash.bytes().all(|byte| byte.is_ascii_hexdigit()) {
        return Err(SidecarError::new(
            "invalid_request",
            "Committed Zcash state hash is invalid",
        ));
    }
    let pending = session.pending_state.as_ref().ok_or_else(|| {
        SidecarError::new("verification_failed", "No Zcash state is awaiting commit")
    })?;
    let actual_hash = hex::encode(Sha256::digest(pending));
    if !actual_hash.eq_ignore_ascii_case(expected_hash) {
        return Err(SidecarError::new(
            "verification_failed",
            "Committed Zcash state does not match the returned state",
        ));
    }
    let pending = session
        .pending_state
        .take()
        .expect("pending Zcash state was just verified");
    session.checkpoint.zeroize();
    session.checkpoint = pending;
    Ok(())
}

fn send_request(network: Network, params: &PrepareParams, amount: u64) -> Result<TransactionRequest, SidecarError> {
        if params.memo_to.is_some() {
            validate_transparent_address(network, &params.to)?;
        } else {
            validate_shielded_address(network, &params.to)?;
        }
        let address = ZcashAddress::try_from_encoded(&params.to)
            .map_err(|_| SidecarError::new("invalid_address", "Invalid Zcash address"))?;
        let memo = match params.memo.clone() {
            Some(value) => {
                if value.len() > MAX_MEMO_BYTES {
                    return Err(SidecarError::new(
                        "invalid_request",
                        "Zcash memo is too long",
                    ));
                }
                Some(
                    MemoBytes::from_bytes(value.as_bytes())
                        .map_err(|_| SidecarError::new("invalid_request", "Invalid Zcash memo"))?,
                )
            }
            None => None,
        };
        let payment = Payment::new(
            address,
            Some(Zatoshis::from_u64(amount).expect("validated Zcash amount")),
            if params.memo_to.is_some() {
                None
            } else {
                memo.clone()
            },
            None,
            None,
            vec![],
        )
        .map_err(|error| SidecarError::operation("Zcash payment is invalid", error))?;
        let mut payments = vec![payment];
        if let Some(memo_to) = params.memo_to.as_deref() {
            let memo = memo.ok_or_else(|| {
                SidecarError::new(
                    "invalid_request",
                    "MayaChain Zcash deposits require a shielded memo",
                )
            })?;
            validate_shielded_address(network, &memo_to)?;
            let memo_address = ZcashAddress::try_from_encoded(&memo_to)
                .map_err(|_| SidecarError::new("invalid_address", "Invalid Zcash memo address"))?;
            payments.push(
                Payment::new(
                    memo_address,
                    Some(Zatoshis::ZERO),
                    Some(memo),
                    None,
                    None,
                    vec![],
                )
                .map_err(|error| SidecarError::operation("Zcash memo payment is invalid", error))?,
            );
        }
        TransactionRequest::new(payments)
            .map_err(|error| SidecarError::operation("Zcash request is invalid", error))
}

fn send_proposal_error(error: ProposeSendError) -> SidecarError {
    match error {
        ProposeSendError::Proposal(zcash_client_backend::data_api::error::Error::InsufficientFunds { .. }) =>
            SidecarError::new("insufficient_balance", "Not enough spendable ZEC including the network fee"),
        error => SidecarError::operation("Zcash proposal failed", error),
    }
}

/// Ask the upstream selector for fees only; never calculate, finalize or relay.
async fn send_proposal_fee(
    client: &mut LightClient,
    request: TransactionRequest,
    amount: u64,
) -> Result<(u64, Option<u64>), SidecarError> {
    let result = client.propose_send(request, AccountId::ZERO).await;
    client.clear_proposal().await;
    match result {
        Ok(proposal) => {
            if proposal.steps().len() != 1 {
                return Err(SidecarError::new("unsupported", "ARX currently supports one-step Zcash sends only"));
            }
            Ok((total_fee(&proposal)
                .map_err(|error| SidecarError::operation("Zcash fee calculation failed", error))?
                .into_u64(), None))
        }
        Err(ProposeSendError::Proposal(
            zcash_client_backend::data_api::error::Error::InsufficientFunds { available, required }
        )) => {
            let fee = required.into_u64().checked_sub(amount).filter(|fee| *fee > 0)
                .ok_or_else(|| SidecarError::new("verification_failed", "Zcash proposal returned an invalid funding requirement"))?;
            Ok((fee, Some(available.into_u64())))
        }
        Err(error) => Err(send_proposal_error(error)),
    }
}

async fn estimate_send_funding<F>(
    client: &mut LightClient,
    requested: u64,
    confirmed_balance: u64,
    request_for: F,
) -> Result<(u64, u64), SidecarError>
where F: Fn(u64) -> Result<TransactionRequest, SidecarError> {
    let (fee, available) = send_proposal_fee(client, request_for(requested)?, requested).await?;
    let available = available.map_or(confirmed_balance, |value| value.min(confirmed_balance));
    let mut maximum = available.saturating_sub(fee);
    for _ in 0..4 {
        if maximum == 0 { return Ok((fee, 0)); }
        let (maximum_fee, shortfall) =
            send_proposal_fee(client, request_for(maximum)?, maximum).await?;
        if let Some(available) = shortfall {
            let next = available.min(confirmed_balance).saturating_sub(maximum_fee);
            if next >= maximum {
                return Err(SidecarError::new("verification_failed", "Zcash maximum-send proposal did not converge"));
            }
            maximum = next;
        } else {
            // This amount was admitted by the actual note selector, including
            // the vault, memo output, change and ZIP-317 fee.
            return Ok((fee, maximum));
        }
    }
    Err(SidecarError::new("verification_failed", "Zcash maximum-send proposal did not converge"))
}

impl Sidecar {
    fn new() -> Self {
        Self { session: None }
    }

    fn session(&self) -> Result<&WalletSession, SidecarError> {
        self.session.as_ref().ok_or_else(|| {
            SidecarError::new("signer_unavailable", "Zcash wallet session is not open")
        })
    }

    fn session_mut(&mut self) -> Result<&mut WalletSession, SidecarError> {
        self.session.as_mut().ok_or_else(|| {
            SidecarError::new("signer_unavailable", "Zcash wallet session is not open")
        })
    }

    async fn dispatch(&mut self, method: &str, params: Value) -> Result<Value, SidecarError> {
        match method {
            "handshake" => Ok(json!({
                "protocolVersion": PROTOCOL_VERSION,
                "chainId": "zcash",
                "engine": "zingolib",
                "engineVersion": ENGINE_VERSION,
                "engineCommit": ENGINE_COMMIT,
                "hostMode": "sidecar",
                "networkAccess": "proxy-only",
                "supportedNetworks": ["zcash-mainnet"]
            })),
            "open" => self.open(parse_params(params)?).await,
            "validate" => self.validate(parse_params(params)?),
            "sync" => self.sync().await,
            "balance" => self.balance().await,
            "history" => self.history(parse_params(params)?).await,
            "receive" => self.receive(parse_params(params)?).await,
            "derive_address" => self.derive_address(parse_params(params)?).await,
            "estimate_send" => self.estimate_send(parse_params(params)?).await,
            "prepare" => self.prepare(parse_params(params)?).await,
            "prepare_shield" => self.prepare_shield(parse_params(params)?).await,
            "prepare_transparent" => self.prepare_transparent(parse_params(params)?).await,
            "prepare_unshield" => self.prepare_unshield(parse_params(params)?).await,
            "finalize" => self.finalize(parse_params(params)?),
            "broadcast" => self.broadcast(parse_params(params)?).await,
            "reload" => self.reload(parse_params(params)?).await,
            "commit" => {
                let params: CommitParams = parse_params(params)?;
                commit_state(self.session_mut()?, &params.expected_state_sha256)?;
                Ok(json!({ "committed": true }))
            }
            "discard" => {
                restore_checkpoint(self.session_mut()?).await?;
                Ok(json!({ "discarded": true }))
            }
            "close" => {
                self.session = None;
                Ok(json!({ "closed": true }))
            }
            _ => Err(SidecarError::new(
                "invalid_request",
                "Unknown sidecar method",
            )),
        }
    }

    async fn open(&mut self, mut params: OpenParams) -> Result<Value, SidecarError> {
        let seed_base64 = Zeroizing::new(std::mem::take(&mut params.seed_base64));
        let wallet_state_base64 = params.wallet_state_base64.take().map(Zeroizing::new);
        if self.session.is_some() {
            return Err(SidecarError::new(
                "invalid_request",
                "Zcash wallet session is already open",
            ));
        }
        let network = Network::parse(&params.network_id)?;
        if params.indexer_uri != network.indexer() {
            return Err(SidecarError::new(
                "network_blocked",
                "Zcash indexer does not match the pinned network endpoint",
            ));
        }
        if params.socks5_address.is_empty()
            || params.socks5_address.len() > 300
            || params.socks5_address.chars().any(char::is_whitespace)
        {
            return Err(SidecarError::new(
                "network_blocked",
                "Verified SOCKS5 endpoint is invalid",
            ));
        }
        if params.birthday_height.is_some() && params.scan_transaction_id.is_some() {
            return Err(SidecarError::new(
                "invalid_request",
                "Zcash open request supplied conflicting scan policies",
            ));
        }
        if params.allow_birthday_migration && params.scan_transaction_id.is_some() {
            return Err(SidecarError::new(
                "invalid_request",
                "Transaction-scoped Zcash state cannot migrate ordinary wallet state",
            ));
        }
        let indexer_uri = params
            .indexer_uri
            .parse::<http::Uri>()
            .map_err(|_| SidecarError::new("network_blocked", "Pinned indexer URI is invalid"))?;
        let transaction_scan = if let Some(transaction_id) = params.scan_transaction_id.as_deref() {
            Some(
                transaction_scan_target(
                    network,
                    &indexer_uri,
                    &params.socks5_address,
                    transaction_id,
                )
                .await?,
            )
        } else {
            None
        };
        let birthday = transaction_scan
            .as_ref()
            .map(|scan| scan.birthday)
            .unwrap_or(params.birthday_height.unwrap_or(sapling_birthday(network)?));
        let mut seed = decode_base64(seed_base64.as_str(), 64, "BIP-39 seed")?;
        if seed.len() != 64 {
            seed.fill(0);
            return Err(SidecarError::new(
                "invalid_request",
                "BIP-39 seed must be exactly 64 bytes",
            ));
        }
        let mut seed_array: [u8; 64] = seed
            .as_slice()
            .try_into()
            .map_err(|_| SidecarError::new("invalid_request", "Invalid BIP-39 seed"))?;
        let expected_client =
            fresh_client(network, &seed_array, params.account_index, birthday).await;
        seed.fill(0);
        seed_array.zeroize();
        let expected_client = expected_client?;
        let expected_address = primary_address(&expected_client).await?;
        let expected_transparent_address = primary_transparent_address(&expected_client).await?;

        let (mut client, checkpoint, initial_state, state_replaced) =
            if let Some(encoded) = wallet_state_base64 {
                let state = Zeroizing::new(decode_base64(
                    encoded.as_str(),
                    MAX_STATE_BYTES,
                    "wallet state",
                )?);
                let loaded = load_wallet(network, state.to_vec(), &expected_address).await?;
                if params.allow_birthday_migration && loaded.birthday() < birthday {
                    let replacement = snapshot_wallet(&expected_client).await?;
                    (
                        expected_client,
                        replacement.clone(),
                        Some(replacement),
                        true,
                    )
                } else {
                    (loaded, state.to_vec(), None, false)
                }
            } else {
                let state = snapshot_wallet(&expected_client).await?;
                (expected_client, state.clone(), Some(state), false)
            };
        if let Some(scan) = transaction_scan {
            let mut wallet = client.wallet().write().await;
            wallet
                .wallet_settings
                .sync_config
                .transparent_address_discovery = TransparentAddressDiscovery::disabled();
            drop(wallet);
            client
                .add_targeted_scan(scan.block_height, scan.transaction_id)
                .await;
        }
        connect_client(&mut client, &indexer_uri, &params.socks5_address).await?;

        self.session = Some(WalletSession {
            client,
            network,
            primary_address: expected_address.clone(),
            indexer_uri,
            socks5_address: params.socks5_address,
            checkpoint,
            pending_state: None,
            prepared: None,
        });
        Ok(json!({
            "networkId": network.id(),
            "address": expected_address,
            "transparentAddress": expected_transparent_address,
            "accountIndex": params.account_index,
            "walletStateBase64": initial_state.map(encode_sensitive),
            "stateReplaced": state_replaced,
            "recoveryScheme": "bip39-seed-zip32-unified-v1",
            "defaultReceiver": "ironwood"
        }))
    }

    fn validate(&self, params: ValidateParams) -> Result<Value, SidecarError> {
        let network = Network::parse(&params.network_id)?;
        let validation = match params.receiver_policy.as_deref() {
            None | Some("shielded") => validate_shielded_address(network, &params.address),
            Some("transparent") => validate_transparent_address(network, &params.address),
            Some(_) => {
                return Err(SidecarError::new(
                    "invalid_request",
                    "Unsupported Zcash receiver policy",
                ));
            }
        };
        match validation {
            Ok(()) => Ok(json!({
                "valid": true,
                "normalizedAddress": params.address,
                "networkId": network.id()
            })),
            Err(error) if error.code == "invalid_address" => Ok(json!({
                "valid": false,
                "reason": error.message,
                "networkId": network.id()
            })),
            Err(error) => Err(error),
        }
    }

    async fn sync(&mut self) -> Result<Value, SidecarError> {
        let session = self.session_mut()?;
        ensure_committed(session)?;
        if session.prepared.is_some() {
            return Err(SidecarError::new(
                "invalid_request",
                "A prepared Zcash transaction must be completed or discarded first",
            ));
        }
        if let Err(error) = session.client.sync_and_await().await {
            let original = SidecarError::operation("Zcash synchronization failed", error);
            restore_checkpoint(session).await?;
            return Err(original);
        }
        let state = snapshot_wallet_or_checkpoint(&session.client, &session.checkpoint).await?;
        let (wallet_state_base64, state_sha256) = stage_state(session, state)?;
        Ok(json!({
            "walletStateBase64": wallet_state_base64,
            "stateSha256": state_sha256,
            "synced": true
        }))
    }

    async fn balance(&self) -> Result<Value, SidecarError> {
        let session = self.session()?;
        ensure_committed(session)?;
        let balance = session
            .client
            .account_balance(AccountId::ZERO)
            .await
            .map_err(|error| SidecarError::operation("Zcash balance failed", error))?;
        let shielded_total = [
            balance.total_ironwood_balance,
            balance.total_orchard_balance,
            balance.total_sapling_balance,
        ]
        .into_iter()
        .flatten()
        .try_fold(0u64, |sum, value| sum.checked_add(value.into_u64()))
        .ok_or_else(|| SidecarError::new("verification_failed", "Zcash balance overflow"))?;
        let shielded_confirmed = [
            balance.confirmed_ironwood_balance,
            balance.confirmed_orchard_balance,
            balance.confirmed_sapling_balance,
        ]
        .into_iter()
        .flatten()
        .try_fold(0u64, |sum, value| sum.checked_add(value.into_u64()))
        .ok_or_else(|| SidecarError::new("verification_failed", "Zcash balance overflow"))?;
        let transparent_total = balance
            .total_transparent_balance
            .map(|value| value.into_u64())
            .unwrap_or(0);
        let transparent_confirmed = balance
            .confirmed_transparent_balance
            .map(|value| value.into_u64())
            .unwrap_or(0);
        let total = shielded_total
            .checked_add(transparent_total)
            .ok_or_else(|| SidecarError::new("verification_failed", "Zcash balance overflow"))?;
        let confirmed = shielded_confirmed
            .checked_add(transparent_confirmed)
            .ok_or_else(|| SidecarError::new("verification_failed", "Zcash balance overflow"))?;
        let block_reference = {
            let wallet = session.client.wallet().read().await;
            wallet
                .sync_state
                .last_known_chain_height()
                .map(u32::from)
                .unwrap_or_else(|| session.client.birthday())
        };
        Ok(json!({
            "amountAtomic": total.to_string(),
            "unlockedAtomic": confirmed.to_string(),
            "shieldedAtomic": shielded_total.to_string(),
            "shieldedUnlockedAtomic": shielded_confirmed.to_string(),
            "transparentAtomic": transparent_total.to_string(),
            "transparentUnlockedAtomic": transparent_confirmed.to_string(),
            "blockReference": block_reference.to_string()
        }))
    }

    async fn history(&self, params: HistoryParams) -> Result<Value, SidecarError> {
        if params.limit == 0 || params.limit > 100 || params.offset > 1_000_000 {
            return Err(SidecarError::new(
                "invalid_request",
                "Invalid Zcash history page",
            ));
        }
        let session = self.session()?;
        ensure_committed(session)?;
        let transfers = session
            .client
            .value_transfers(true)
            .await
            .map_err(|error| SidecarError::operation("Zcash history failed", error))?;
        let mut indices = HashMap::<String, usize>::new();
        let mut grouped = Vec::<HistoryAggregate>::new();
        for transfer in transfers.iter() {
            let txid = transfer.txid.to_string();
            let sent_pools = transfer
                .pools_sent_from
                .iter()
                .map(ToString::to_string)
                .collect::<Vec<_>>();
            let received_pools = transfer
                .pools_received
                .iter()
                .map(ToString::to_string)
                .collect::<Vec<_>>();
            if let Some(index) = indices.get(&txid).copied() {
                let aggregate = &mut grouped[index];
                aggregate.amount_atomic = aggregate
                    .amount_atomic
                    .checked_add(transfer.value)
                    .ok_or_else(|| {
                        SidecarError::new("verification_failed", "Zcash history amount overflow")
                    })?;
                if aggregate.direction != direction_name(transfer.kind) {
                    aggregate.direction = "self";
                }
                if aggregate.counterparty != transfer.recipient_address {
                    aggregate.counterparty = None;
                }
                for pool in sent_pools {
                    if !aggregate.pools_sent_from.contains(&pool) {
                        aggregate.pools_sent_from.push(pool);
                    }
                }
                for pool in received_pools {
                    if !aggregate.pools_received.contains(&pool) {
                        aggregate.pools_received.push(pool);
                    }
                }
            } else {
                indices.insert(txid.clone(), grouped.len());
                grouped.push(HistoryAggregate {
                    transaction_id: txid,
                    status: status_name(transfer.status),
                    direction: direction_name(transfer.kind),
                    amount_atomic: transfer.value,
                    counterparty: transfer.recipient_address.clone(),
                    block_reference: u32::from(transfer.blockheight),
                    timestamp_unix: timestamp_iso(transfer.datetime),
                    fee_atomic: transfer.transaction_fee.unwrap_or(0),
                    pools_sent_from: sent_pools,
                    pools_received: received_pools,
                });
            }
        }
        let total_items = grouped.len();
        let items = grouped
            .into_iter()
            .skip(params.offset)
            .take(params.limit)
            .map(|item| {
                json!({
                    "transactionId": item.transaction_id,
                    "status": item.status,
                    "direction": item.direction,
                    "amountAtomic": item.amount_atomic.to_string(),
                    "counterparty": item.counterparty,
                    "blockReference": item.block_reference.to_string(),
                    "timestampUnix": item.timestamp_unix,
                    "feeAtomic": item.fee_atomic.to_string(),
                    "poolsSentFrom": item.pools_sent_from,
                    "poolsReceived": item.pools_received
                })
            })
            .collect::<Vec<_>>();
        let next_offset = params.offset + items.len();
        let complete = next_offset >= total_items;
        Ok(json!({
            "items": items,
            "complete": complete,
            "nextCursor": if complete { Value::Null } else { json!(next_offset.to_string()) }
        }))
    }

    async fn receive(&mut self, params: ReceiveParams) -> Result<Value, SidecarError> {
        if params.address_index > MAX_ADDRESS_INDEX {
            return Err(SidecarError::new(
                "invalid_request",
                "Zcash address index is too large",
            ));
        }
        let receiver_policy = ReceivePolicy::parse(params.receiver_policy.as_deref())?;
        let session = self.session_mut()?;
        ensure_committed(session)?;
        if session.prepared.is_some() {
            return Err(SidecarError::new(
                "invalid_request",
                "A prepared Zcash transaction must be completed or discarded first",
            ));
        }
        let address = receive_address(
            &mut session.client,
            session.network,
            params.address_index,
            receiver_policy,
        )
        .await?;
        let state = snapshot_wallet_or_checkpoint(&session.client, &session.checkpoint).await?;
        let (wallet_state_base64, state_sha256) = stage_state(session, state)?;
        Ok(json!({
            "address": address,
            "addressIndex": params.address_index,
            "receiver": receiver_policy.label(),
            "walletStateBase64": wallet_state_base64,
            "stateSha256": state_sha256
        }))
    }

    async fn derive_address(
        &mut self,
        mut params: DeriveAddressParams,
    ) -> Result<Value, SidecarError> {
        if params.address_index > MAX_ADDRESS_INDEX {
            return Err(SidecarError::new(
                "invalid_request",
                "Zcash address index is too large",
            ));
        }
        let network = Network::parse(&params.network_id)?;
        let receiver_policy = ReceivePolicy::parse(params.receiver_policy.as_deref())?;
        if receiver_policy != ReceivePolicy::Sapling {
            return Err(SidecarError::new(
                "unsupported",
                "Stateless derivation is available only for Sapling swap receivers",
            ));
        }
        let seed_base64 = Zeroizing::new(std::mem::take(&mut params.seed_base64));
        let mut seed = decode_base64(seed_base64.as_str(), 64, "BIP-39 seed")?;
        if seed.len() != 64 {
            seed.fill(0);
            return Err(SidecarError::new(
                "invalid_request",
                "BIP-39 seed must be exactly 64 bytes",
            ));
        }
        let mut seed_array: [u8; 64] = seed
            .as_slice()
            .try_into()
            .map_err(|_| SidecarError::new("invalid_request", "Invalid BIP-39 seed"))?;
        let address = derive_sapling_receive_address(
            network,
            &seed_array,
            params.account_index,
            params.address_index,
        );
        seed.fill(0);
        seed_array.zeroize();
        let address = address?;
        Ok(json!({
            "networkId": network.id(),
            "address": address,
            "accountIndex": params.account_index,
            "addressIndex": params.address_index,
            "receiver": receiver_policy.label()
        }))
    }

    async fn estimate_send(&mut self, params: PrepareParams) -> Result<Value, SidecarError> {
        let amount = parse_amount(&params.amount_atomic)?;
        let session = self.session_mut()?;
        ensure_committed(session)?;
        if session.prepared.is_some() {
            return Err(SidecarError::new("invalid_request", "Another Zcash transaction is already prepared"));
        }
        let balance = session.client.account_balance(AccountId::ZERO).await
            .map_err(|error| SidecarError::operation("Zcash balance failed", error))?;
        let confirmed = [
            balance.confirmed_ironwood_balance,
            balance.confirmed_orchard_balance,
            balance.confirmed_sapling_balance,
        ].into_iter().flatten()
            .try_fold(0u64, |sum, value| sum.checked_add(value.into_u64()))
            .ok_or_else(|| SidecarError::new("verification_failed", "Zcash balance overflow"))?;
        let network = session.network;
        let (fee, maximum) = estimate_send_funding(
            &mut session.client, amount, confirmed,
            |value| send_request(network, &params, value),
        ).await?;
        Ok(json!({ "feeAtomic": fee.to_string(), "maximumAmountAtomic": maximum.to_string() }))
    }

    async fn prepare(&mut self, params: PrepareParams) -> Result<Value, SidecarError> {
        let amount = parse_amount(&params.amount_atomic)?;
        let protocol_deposit = params.memo_to.is_some();
        let session = self.session_mut()?;
        ensure_committed(session)?;
        if session.prepared.is_some() {
            return Err(SidecarError::new(
                "invalid_request",
                "Another Zcash transaction is already prepared",
            ));
        }
        let request = send_request(session.network, &params, amount)?;
        let proposal = session
            .client
            .propose_send(request, AccountId::ZERO)
            .await
            .map_err(send_proposal_error)?;
        if proposal.steps().len() != 1 {
            session.client.clear_proposal().await;
            return Err(SidecarError::new(
                "unsupported",
                "ARX currently supports one-step Zcash sends only",
            ));
        }
        let fee = match total_fee(&proposal) {
            Ok(fee) => fee.into_u64(),
            Err(error) => {
                session.client.clear_proposal().await;
                return Err(SidecarError::operation(
                    "Zcash fee calculation failed",
                    error,
                ));
            }
        };
        let transaction_ids = match session.client.calculate_stored_proposal().await {
            Ok(transaction_ids) => transaction_ids,
            Err(error) => {
                let original = SidecarError::operation("Zcash transaction build failed", error);
                restore_checkpoint(session).await?;
                return Err(original);
            }
        };
        if transaction_ids.len() != 1 {
            restore_checkpoint(session).await?;
            return Err(SidecarError::new(
                "unsupported",
                "ARX currently supports one-step Zcash sends only",
            ));
        }
        let transaction_id = transaction_ids.head.to_string();
        let mut token = [0u8; 32];
        rand::rngs::OsRng.fill_bytes(&mut token);
        session.prepared = Some(PreparedTransaction {
            token,
            transaction_ids,
            transaction_id: transaction_id.clone(),
            state: PreparedState::Prepared,
        });
        Ok(json!({
            "tokenBase64": BASE64.encode(token),
            "transactionId": transaction_id,
            "amountAtomic": amount.to_string(),
            "feeAtomic": fee.to_string(),
            "warnings": if protocol_deposit {
                vec![
                    "The MayaChain vault output and its amount are transparent; the routing memo is carried by a separate shielded output.",
                    "The selected lightwallet indexer remains untrusted."
                ]
            } else {
                vec![
                    "Shielded Zcash recipients and amounts are private on-chain; the selected lightwallet indexer remains untrusted."
                ]
            }
        }))
    }

    async fn prepare_shield(
        &mut self,
        _params: PrepareShieldParams,
    ) -> Result<Value, SidecarError> {
        let session = self.session_mut()?;
        ensure_committed(session)?;
        if session.prepared.is_some() {
            return Err(SidecarError::new(
                "invalid_request",
                "Another Zcash transaction is already prepared",
            ));
        }
        let proposal = session
            .client
            .propose_shield(AccountId::ZERO)
            .await
            .map_err(|error| SidecarError::operation("Zcash shield proposal failed", error))?;
        if proposal.steps().len() != 1 {
            session.client.clear_proposal().await;
            return Err(SidecarError::new(
                "unsupported",
                "ARX currently supports one-step Zcash shielding only",
            ));
        }
        let step = proposal.steps().first();
        let fee = step.balance().fee_required().into_u64();
        let amount = step
            .balance()
            .proposed_change()
            .iter()
            .try_fold(0u64, |sum, change| {
                sum.checked_add(change.value().into_u64())
            })
            .ok_or_else(|| {
                SidecarError::new("verification_failed", "Zcash shield amount overflow")
            })?;
        if amount == 0 {
            session.client.clear_proposal().await;
            return Err(SidecarError::new(
                "invalid_amount",
                "No confirmed transparent ZEC is available to shield",
            ));
        }
        let transaction_ids = match session.client.calculate_stored_proposal().await {
            Ok(transaction_ids) => transaction_ids,
            Err(error) => {
                let original =
                    SidecarError::operation("Zcash shield transaction build failed", error);
                restore_checkpoint(session).await?;
                return Err(original);
            }
        };
        if transaction_ids.len() != 1 {
            restore_checkpoint(session).await?;
            return Err(SidecarError::new(
                "unsupported",
                "ARX currently supports one-step Zcash shielding only",
            ));
        }
        let transaction_id = transaction_ids.head.to_string();
        let mut token = [0u8; 32];
        rand::rngs::OsRng.fill_bytes(&mut token);
        session.prepared = Some(PreparedTransaction {
            token,
            transaction_ids,
            transaction_id: transaction_id.clone(),
            state: PreparedState::Prepared,
        });
        Ok(json!({
            "tokenBase64": BASE64.encode(token),
            "transactionId": transaction_id,
            "amountAtomic": amount.to_string(),
            "feeAtomic": fee.to_string(),
            "warnings": [
                "All confirmed transparent ZEC is being swept into the Ironwood shielded pool.",
                "The transparent funds and this shielding transaction remain publicly linkable; later Ironwood spends hide recipient and amount.",
                "The selected lightwallet indexer remains untrusted."
            ]
        }))
    }

    async fn prepare_transparent(
        &mut self,
        params: PrepareTransparentParams,
    ) -> Result<Value, SidecarError> {
        let amount = parse_amount(&params.amount_atomic)?;
        if let Some(memo) = params.memo.as_deref() {
            if !memo.starts_with("=:") || memo.len() > 80
                || !memo.bytes().all(|byte| (0x20..=0x7e).contains(&byte)) {
                return Err(SidecarError::new("invalid_request", "Invalid THORChain Zcash OP_RETURN memo"));
            }
        }
        let session = self.session_mut()?;
        ensure_committed(session)?;
        if session.prepared.is_some() {
            return Err(SidecarError::new(
                "invalid_request",
                "Another Zcash transaction is already prepared",
            ));
        }
        validate_transparent_address(session.network, &params.to)?;
        let address = ZcashAddress::try_from_encoded(&params.to)
            .map_err(|_| SidecarError::new("invalid_address", "Invalid Zcash address"))?;
        let payment = Payment::new(
            address,
            Some(Zatoshis::from_u64(amount).expect("validated Zcash amount")),
            None,
            None,
            None,
            params.memo.as_ref().map(|memo|
                vec![("arx-thorchain-memo".to_owned(), memo.clone())]
            ).unwrap_or_default(),
        )
        .map_err(|error| SidecarError::operation("Zcash payment is invalid", error))?;
        let request = TransactionRequest::new(vec![payment])
            .map_err(|error| SidecarError::operation("Zcash request is invalid", error))?;
        let proposal = session
            .client
            .propose_transparent_send(request, AccountId::ZERO)
            .await
            .map_err(|error| SidecarError::operation("Zcash transparent proposal failed", error))?;
        if proposal.steps().len() != 1 {
            session.client.clear_proposal().await;
            return Err(SidecarError::new(
                "unsupported",
                "ARX currently supports one-step transparent Zcash sends only",
            ));
        }
        if params.memo.is_some() {
            let primary = primary_transparent_address(&session.client).await?;
            let step = proposal.steps().first();
            let valid_inputs = !step.transparent_inputs().is_empty()
                && step.shielded_inputs().is_none()
                && step.transparent_inputs().iter().all(|input|
                    input.recipient_address()
                        .to_zcash_address(session.network.chain_type().network_type()).to_string() == primary);
            if !valid_inputs || step.balance().proposed_change().iter().any(|change|
                change.output_pool() != PoolType::Transparent || change.is_ephemeral()) {
                session.client.clear_proposal().await;
                return Err(SidecarError::new("verification_failed", "THORChain Zcash inputs or transparent change differ from the reviewed refund address"));
            }
        }
        let fee = match total_fee(&proposal) {
            Ok(fee) => fee.into_u64(),
            Err(error) => {
                session.client.clear_proposal().await;
                return Err(SidecarError::operation(
                    "Zcash transparent fee calculation failed",
                    error,
                ));
            }
        };
        let transaction_ids = match session.client.calculate_stored_proposal().await {
            Ok(transaction_ids) => transaction_ids,
            Err(error) => {
                let original =
                    SidecarError::operation("Zcash transparent transaction build failed", error);
                restore_checkpoint(session).await?;
                return Err(original);
            }
        };
        if transaction_ids.len() != 1 {
            restore_checkpoint(session).await?;
            return Err(SidecarError::new(
                "unsupported",
                "ARX currently supports one-step transparent Zcash sends only",
            ));
        }
        let transaction_id = transaction_ids.head.to_string();
        let mut token = [0u8; 32];
        rand::rngs::OsRng.fill_bytes(&mut token);
        session.prepared = Some(PreparedTransaction {
            token,
            transaction_ids,
            transaction_id: transaction_id.clone(),
            state: PreparedState::Prepared,
        });
        Ok(json!({
            "tokenBase64": BASE64.encode(token),
            "transactionId": transaction_id,
            "amountAtomic": amount.to_string(),
            "feeAtomic": fee.to_string(),
            "warnings": [
                "This transaction spends only transparent ZEC and is publicly linkable on-chain.",
                if params.memo.is_some() {
                    "THORChain deposit: the vault is output zero, the memo is public OP_RETURN, and change returns to the transparent input address."
                } else {
                    "Any change is returned to the wallet's shielded pool instead of creating another public output."
                },
                "The selected lightwallet indexer remains untrusted."
            ]
        }))
    }

    async fn prepare_unshield(
        &mut self,
        _params: PrepareUnshieldParams,
    ) -> Result<Value, SidecarError> {
        let session = self.session_mut()?;
        ensure_committed(session)?;
        if session.prepared.is_some() {
            return Err(SidecarError::new(
                "invalid_request",
                "Another Zcash transaction is already prepared",
            ));
        }
        let transparent_address = primary_transparent_address(&session.client).await?;
        validate_transparent_address(session.network, &transparent_address)?;
        let address = ZcashAddress::try_from_encoded(&transparent_address)
            .map_err(|_| SidecarError::new("invalid_address", "Invalid Zcash address"))?;
        let proposal = session
            .client
            .propose_send_all(address, false, None, AccountId::ZERO)
            .await
            .map_err(|error| SidecarError::operation("Zcash unshield proposal failed", error))?;
        if proposal.steps().len() != 1 {
            session.client.clear_proposal().await;
            return Err(SidecarError::new(
                "unsupported",
                "ARX currently supports one-step Zcash unshielding only",
            ));
        }
        let fee = match total_fee(&proposal) {
            Ok(fee) => fee.into_u64(),
            Err(error) => {
                session.client.clear_proposal().await;
                return Err(SidecarError::operation(
                    "Zcash unshield fee calculation failed",
                    error,
                ));
            }
        };
        let amount = match total_payment_amount(&proposal) {
            Ok(amount) => amount.into_u64(),
            Err(error) => {
                session.client.clear_proposal().await;
                return Err(SidecarError::operation(
                    "Zcash unshield amount calculation failed",
                    error,
                ));
            }
        };
        if amount == 0 {
            session.client.clear_proposal().await;
            return Err(SidecarError::new(
                "invalid_amount",
                "No confirmed shielded ZEC is available to unshield",
            ));
        }
        let transaction_ids = match session.client.calculate_stored_proposal().await {
            Ok(transaction_ids) => transaction_ids,
            Err(error) => {
                let original =
                    SidecarError::operation("Zcash unshield transaction build failed", error);
                restore_checkpoint(session).await?;
                return Err(original);
            }
        };
        if transaction_ids.len() != 1 {
            restore_checkpoint(session).await?;
            return Err(SidecarError::new(
                "unsupported",
                "ARX currently supports one-step Zcash unshielding only",
            ));
        }
        let transaction_id = transaction_ids.head.to_string();
        let mut token = [0u8; 32];
        rand::rngs::OsRng.fill_bytes(&mut token);
        session.prepared = Some(PreparedTransaction {
            token,
            transaction_ids,
            transaction_id: transaction_id.clone(),
            state: PreparedState::Prepared,
        });
        Ok(json!({
            "tokenBase64": BASE64.encode(token),
            "transactionId": transaction_id,
            "amountAtomic": amount.to_string(),
            "feeAtomic": fee.to_string(),
            "warnings": [
                "All confirmed spendable shielded ZEC will be moved to this wallet's transparent address.",
                "The new transparent output and every later transparent spend are publicly visible on-chain.",
                "The selected lightwallet indexer remains untrusted."
            ]
        }))
    }

    fn finalize(&mut self, params: PreparedTokenParams) -> Result<Value, SidecarError> {
        let token = decode_base64(&params.token_base64, 32, "prepared token")?;
        let session = self.session_mut()?;
        ensure_committed(session)?;
        let prepared = session.prepared.as_mut().ok_or_else(|| {
            SidecarError::new(
                "verification_failed",
                "Prepared Zcash transaction is missing",
            )
        })?;
        if token.as_slice() != prepared.token
            || params.expected_transaction_id != prepared.transaction_id
            || prepared.state != PreparedState::Prepared
        {
            return Err(SidecarError::new(
                "verification_failed",
                "Prepared Zcash transaction does not match the preview",
            ));
        }
        prepared.state = PreparedState::Finalized;
        Ok(json!({
            "tokenBase64": params.token_base64,
            "transactionId": prepared.transaction_id
        }))
    }

    async fn broadcast(&mut self, params: PreparedTokenParams) -> Result<Value, SidecarError> {
        let token = decode_base64(&params.token_base64, 32, "finalized token")?;
        let session = self.session_mut()?;
        ensure_committed(session)?;
        if !session.network.broadcast_enabled() {
            return Err(SidecarError::new(
                "unsupported",
                "Zcash mainnet broadcast remains disabled until packaged Windows release verification",
            ));
        }
        let prepared = session.prepared.take().ok_or_else(|| {
            SidecarError::new(
                "verification_failed",
                "Finalized Zcash transaction is missing",
            )
        })?;
        if token.as_slice() != prepared.token
            || params.expected_transaction_id != prepared.transaction_id
            || prepared.state != PreparedState::Finalized
        {
            session.prepared = Some(prepared);
            return Err(SidecarError::new(
                "verification_failed",
                "Finalized Zcash transaction does not match the preview",
            ));
        }
        let result = session
            .client
            .transmit_calculated(prepared.transaction_ids.clone())
            .await
            .map_err(|error| SidecarError::operation("Zcash broadcast failed", error));
        let transaction_ids = match result {
            Ok(transaction_ids) => transaction_ids,
            Err(error) => {
                restore_checkpoint(session).await?;
                return Err(error);
            }
        };
        let transaction_id = transaction_ids.head.to_string();
        if transaction_id != prepared.transaction_id {
            return Err(SidecarError::new(
                "verification_failed",
                "Zcash indexer accepted a different transaction ID",
            ));
        }
        let state = snapshot_wallet(&session.client).await?;
        let (wallet_state_base64, state_sha256) = stage_state(session, state)?;
        Ok(json!({
            "transactionId": transaction_id,
            "walletStateBase64": wallet_state_base64,
            "stateSha256": state_sha256,
            "acceptedAtUnixMs": SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .map_err(|_| SidecarError::new("verification_failed", "System clock is invalid"))?
                .as_millis().to_string()
        }))
    }

    async fn reload(&mut self, mut params: ReloadParams) -> Result<Value, SidecarError> {
        let encoded = Zeroizing::new(std::mem::take(&mut params.wallet_state_base64));
        let session = self.session_mut()?;
        ensure_committed(session)?;
        let state = Zeroizing::new(decode_base64(
            encoded.as_str(),
            MAX_STATE_BYTES,
            "wallet state",
        )?);
        let mut client =
            load_wallet(session.network, state.to_vec(), &session.primary_address).await?;
        connect_client(&mut client, &session.indexer_uri, &session.socks5_address).await?;
        session.client = client;
        session.checkpoint.zeroize();
        session.checkpoint = state.to_vec();
        session.prepared = None;
        Ok(json!({ "reloaded": true }))
    }
}

async fn read_frame<R: AsyncRead + Unpin>(reader: &mut R) -> Result<Option<Vec<u8>>, SidecarError> {
    let mut header = [0u8; 4];
    match reader.read(&mut header[..1]).await {
        Ok(0) => return Ok(None),
        Ok(_) => {}
        Err(error) => return Err(SidecarError::operation("Sidecar input failed", error)),
    }
    reader
        .read_exact(&mut header[1..])
        .await
        .map_err(|error| SidecarError::operation("Sidecar input failed", error))?;
    let length = u32::from_be_bytes(header) as usize;
    if length == 0 || length > MAX_FRAME_BYTES {
        return Err(SidecarError::new(
            "invalid_request",
            "Sidecar frame length is invalid",
        ));
    }
    let mut body = vec![0u8; length];
    reader
        .read_exact(&mut body)
        .await
        .map_err(|error| SidecarError::operation("Sidecar input failed", error))?;
    Ok(Some(body))
}

async fn write_frame<W: AsyncWrite + Unpin>(
    writer: &mut W,
    value: &Value,
) -> Result<(), SidecarError> {
    let body = Zeroizing::new(
        serde_json::to_vec(value)
            .map_err(|error| SidecarError::operation("Sidecar response encoding failed", error))?,
    );
    if body.is_empty() || body.len() > MAX_FRAME_BYTES || body.len() > u32::MAX as usize {
        return Err(SidecarError::new(
            "verification_failed",
            "Sidecar response is too large",
        ));
    }
    writer
        .write_all(&(body.len() as u32).to_be_bytes())
        .await
        .map_err(|error| SidecarError::operation("Sidecar output failed", error))?;
    writer
        .write_all(&body)
        .await
        .map_err(|error| SidecarError::operation("Sidecar output failed", error))?;
    writer
        .flush()
        .await
        .map_err(|error| SidecarError::operation("Sidecar output failed", error))
}

#[tokio::main]
async fn main() {
    let mut input = tokio::io::stdin();
    let mut output = tokio::io::stdout();
    let mut sidecar = Sidecar::new();

    loop {
        let mut frame = match read_frame(&mut input).await {
            Ok(Some(frame)) => frame,
            Ok(None) => break,
            Err(_) => break,
        };
        let request_result = serde_json::from_slice::<Request>(&frame);
        frame.zeroize();
        let request = match request_result {
            Ok(request) if !request.id.is_empty() && request.id.len() <= 128 => request,
            _ => break,
        };
        let result = sidecar.dispatch(&request.method, request.params).await;
        let mut response = match result {
            Ok(value) => json!({
                "id": request.id,
                "ok": true,
                "result": value,
            }),
            Err(error) => json!({
                "id": request.id,
                "ok": false,
                "error": {
                    "code": error.code,
                    "message": error.message,
                },
            }),
        };
        let write_result = write_frame(&mut output, &response).await;
        zeroize_json(&mut response);
        if write_result.is_err() {
            break;
        }
        if request.method == "close" {
            break;
        }
    }
}

fn zeroize_json(value: &mut Value) {
    match value {
        Value::String(text) => text.zeroize(),
        Value::Array(values) => values.iter_mut().for_each(zeroize_json),
        Value::Object(values) => values.values_mut().for_each(zeroize_json),
        Value::Null | Value::Bool(_) | Value::Number(_) => {}
    }
}

#[cfg(test)]
mod tests {
    use std::num::NonZeroU32;

    use bip0039::{English, Mnemonic};
    use tokio::io::{AsyncWriteExt as _, duplex};

    use super::*;

    const ABANDON_ART_SEED: &str = "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon art";

    fn bip39_seed() -> [u8; 64] {
        Mnemonic::<English>::from_phrase(ABANDON_ART_SEED)
            .expect("canonical test mnemonic")
            .to_seed("")
    }

    fn mnemonic_config(network: Network) -> ClientConfig {
        let chain_type = network.chain_type();
        let birthday = chain_type
            .activation_height(NetworkUpgrade::Sapling)
            .expect("Sapling activation height");
        client_config(
            network,
            WalletConfig::MnemonicPhrase {
                mnemonic_phrase: ABANDON_ART_SEED.to_string(),
                no_of_accounts: NonZeroU32::new(1).expect("nonzero account count"),
                birthday: u32::from(birthday),
                wallet_settings: WalletSettings::default(),
            },
        )
        .expect("mnemonic client config")
    }

    fn maya_test_request(client_wallet: &zingolib::wallet::LightWallet) -> impl Fn(u64) -> Result<TransactionRequest, SidecarError> + use<> {
        let vault = ZcashAddress::try_from_encoded(
            client_wallet.transparent_addresses().values().next().unwrap()
        ).unwrap();
        let mut recipient = zingolib::testutils::synthetic_wallet::SyntheticWalletBuilder::new(ABANDON_ART_SEED).build();
        let (_, address) = recipient.generate_unified_address(ReceiverSelection::sapling_only(), AccountId::ZERO).unwrap();
        let memo_to = ZcashAddress::try_from_encoded(&address.encode(&recipient.chain_type())).unwrap();
        move |amount| TransactionRequest::new(vec![
            Payment::without_memo(vault.clone(), Zatoshis::from_u64(amount).unwrap()),
            Payment::new(memo_to.clone(), Some(Zatoshis::ZERO),
                Some(MemoBytes::from_bytes(b"=:b:destination:100/1/0").unwrap()), None, None, vec![]).unwrap(),
        ]).map_err(|error| SidecarError::operation("Test payment failed", error))
    }

    #[tokio::test]
    async fn maya_max_reserves_the_upstream_fee_without_building_a_transaction() {
        let wallet = zingolib::testutils::synthetic_wallet::SyntheticWalletBuilder::new(ABANDON_ART_SEED)
            .ironwood_note(1_062_433).build();
        let request_for = maya_test_request(&wallet);
        let mut client = LightClient::new_for_test(wallet).await;
        let (fee, maximum) = estimate_send_funding(&mut client, 1_062_433, 1_062_433, &request_for).await.unwrap();
        assert_eq!(fee, 25_000);
        assert_eq!(maximum, 1_037_433);
        let (final_fee, shortfall) = send_proposal_fee(&mut client, request_for(maximum).unwrap(), maximum).await.unwrap();
        assert!(shortfall.is_none());
        assert!(maximum + final_fee <= 1_062_433);
        assert_eq!(client.account_balance(AccountId::ZERO).await.unwrap().total_ironwood_balance.unwrap().into_u64(), 1_062_433);
    }

    #[tokio::test]
    async fn maya_max_uses_actual_multiple_note_selection() {
        let wallet = zingolib::testutils::synthetic_wallet::SyntheticWalletBuilder::new(ABANDON_ART_SEED)
            .ironwood_note(50_000).ironwood_note(50_000).ironwood_note(50_000)
            .ironwood_note(50_000).ironwood_note(50_000).build();
        let request_for = maya_test_request(&wallet);
        let mut client = LightClient::new_for_test(wallet).await;
        let (fee, maximum) = estimate_send_funding(&mut client, 250_000, 250_000, &request_for).await.unwrap();
        assert!(fee > 25_000);
        let (final_fee, shortfall) = send_proposal_fee(&mut client, request_for(maximum).unwrap(), maximum).await.unwrap();
        assert!(shortfall.is_none());
        assert!(maximum + final_fee <= 250_000);
    }

    #[tokio::test]
    async fn raw_bip39_seed_matches_zingo_mnemonic_derivation() {
        let seed = bip39_seed();
        let direct = fresh_client(
            Network::Mainnet,
            &seed,
            0,
            sapling_birthday(Network::Mainnet).expect("Sapling birthday"),
        )
        .await
        .expect("direct seed wallet");
        let canonical = LightClient::new(mnemonic_config(Network::Mainnet), true)
            .await
            .expect("Zingo mnemonic wallet");
        assert_eq!(
            primary_address(&direct).await.expect("direct address"),
            primary_address(&canonical)
                .await
                .expect("canonical address")
        );
    }

    #[tokio::test]
    async fn derived_mainnet_address_is_shielded_and_network_valid() {
        let seed = bip39_seed();
        let mainnet = primary_address(
            &fresh_client(
                Network::Mainnet,
                &seed,
                0,
                sapling_birthday(Network::Mainnet).expect("Sapling birthday"),
            )
            .await
            .expect("mainnet wallet"),
        )
        .await
        .expect("mainnet address");
        assert!(validate_shielded_address(Network::Mainnet, &mainnet).is_ok());
        assert!(
            validate_shielded_address(Network::Mainnet, "t1Hsc1LR8yKnbbe3twRp88p6vFfC5t7DLbs")
                .is_err()
        );
    }

    #[tokio::test]
    async fn sapling_receiver_is_tracked_stable_and_separate_from_ironwood_rotation() {
        let seed = bip39_seed();
        let mut client = fresh_client(
            Network::Mainnet,
            &seed,
            0,
            sapling_birthday(Network::Mainnet).expect("Sapling birthday"),
        )
        .await
        .expect("mainnet wallet");
        let primary = primary_address(&client).await.expect("primary address");
        let sapling = receive_address(&mut client, Network::Mainnet, 0, ReceivePolicy::Sapling)
            .await
            .expect("Sapling receiver");
        assert!(sapling.starts_with("zs1"));
        assert!(validate_shielded_address(Network::Mainnet, &sapling).is_ok());
        assert_eq!(
            receive_address(&mut client, Network::Mainnet, 0, ReceivePolicy::Sapling)
                .await
                .expect("stable Sapling receiver"),
            sapling
        );
        let next_ironwood =
            receive_address(&mut client, Network::Mainnet, 1, ReceivePolicy::Ironwood)
                .await
                .expect("second Ironwood receiver");
        assert!(next_ironwood.starts_with("u1"));
        assert_ne!(next_ironwood, primary);

        let state = snapshot_wallet(&client).await.expect("wallet state");
        let mut restored = load_wallet(Network::Mainnet, state, &primary)
            .await
            .expect("restored wallet");
        assert_eq!(
            receive_address(&mut restored, Network::Mainnet, 0, ReceivePolicy::Sapling,)
                .await
                .expect("restored Sapling receiver"),
            sapling
        );
        assert_eq!(
            derive_sapling_receive_address(Network::Mainnet, &seed, 0, 0)
                .expect("stateless Sapling receiver"),
            sapling
        );
    }

    #[tokio::test]
    async fn usk_state_roundtrips_without_mnemonic_text_and_is_address_bound() {
        let seed = bip39_seed();
        let source = fresh_client(
            Network::Mainnet,
            &seed,
            0,
            sapling_birthday(Network::Mainnet).expect("Sapling birthday"),
        )
        .await
        .expect("source wallet");
        let address = primary_address(&source).await.expect("source address");
        let state = snapshot_wallet(&source).await.expect("wallet state");

        assert!(
            !state
                .windows(ABANDON_ART_SEED.len())
                .any(|window| window == ABANDON_ART_SEED.as_bytes())
        );

        let restored = load_wallet(Network::Mainnet, state.clone(), &address)
            .await
            .expect("round-tripped wallet");
        assert_eq!(
            primary_address(&restored).await.expect("restored address"),
            address
        );
        let mismatch = load_wallet(Network::Mainnet, state, "u1not-the-wallet-address").await;
        assert!(matches!(
            mismatch,
            Err(SidecarError {
                code: "verification_failed",
                ..
            })
        ));
    }

    #[tokio::test]
    async fn unchanged_wallet_reuses_its_authenticated_checkpoint() {
        let seed = bip39_seed();
        let client = fresh_client(
            Network::Mainnet,
            &seed,
            0,
            sapling_birthday(Network::Mainnet).expect("Sapling birthday"),
        )
        .await
        .expect("test wallet");
        let checkpoint = snapshot_wallet(&client).await.expect("checkpoint");

        let repeated = snapshot_wallet_or_checkpoint(&client, &checkpoint)
            .await
            .expect("unchanged checkpoint");

        assert_eq!(repeated, checkpoint);
    }

    #[tokio::test]
    async fn returned_state_requires_an_exact_commit_before_more_work() {
        let seed = bip39_seed();
        let client = fresh_client(
            Network::Mainnet,
            &seed,
            0,
            sapling_birthday(Network::Mainnet).expect("Sapling birthday"),
        )
        .await
        .expect("test wallet");
        let address = primary_address(&client).await.expect("test address");
        let checkpoint = snapshot_wallet(&client).await.expect("checkpoint");
        let mut session = WalletSession {
            client,
            network: Network::Mainnet,
            primary_address: address,
            indexer_uri: Network::Mainnet
                .indexer()
                .parse()
                .expect("test indexer URI"),
            socks5_address: "127.0.0.1:9050".to_string(),
            checkpoint: checkpoint.clone(),
            pending_state: None,
            prepared: None,
        };
        let changed = b"new authenticated state".to_vec();
        let (encoded, hash) = stage_state(&mut session, changed.clone()).expect("stage state");
        assert_eq!(BASE64.decode(encoded).expect("encoded state"), changed);
        assert!(ensure_committed(&session).is_err());
        assert!(commit_state(&mut session, &"00".repeat(32)).is_err());
        assert!(session.pending_state.is_some());

        commit_state(&mut session, &hash).expect("commit exact state");
        assert!(ensure_committed(&session).is_ok());
        assert!(session.pending_state.is_none());
        assert_eq!(session.checkpoint, changed);
        assert_ne!(session.checkpoint, checkpoint);
    }

    #[tokio::test]
    async fn framing_distinguishes_clean_eof_from_truncation_and_rejects_bounds() {
        let (writer, mut reader) = duplex(64);
        drop(writer);
        assert!(read_frame(&mut reader).await.expect("clean EOF").is_none());

        let (mut writer, mut reader) = duplex(64);
        writer.write_all(&[0, 0]).await.expect("partial header");
        drop(writer);
        assert!(read_frame(&mut reader).await.is_err());

        for invalid_length in [0usize, MAX_FRAME_BYTES + 1] {
            let (mut writer, mut reader) = duplex(64);
            writer
                .write_all(&(invalid_length as u32).to_be_bytes())
                .await
                .expect("length header");
            assert!(read_frame(&mut reader).await.is_err());
        }

        let (mut writer, mut reader) = duplex(64);
        writer.write_all(&3u32.to_be_bytes()).await.expect("header");
        writer.write_all(b"arx").await.expect("body");
        assert_eq!(
            read_frame(&mut reader)
                .await
                .expect("valid frame")
                .expect("body"),
            b"arx"
        );
    }

    #[test]
    fn thorchain_vault_change_op_return_layout_and_zip317_fees() {
        use zcash_primitives::transaction::fees::{FeeRule as _, transparent::InputSize, zip317::FeeRule};
        use zcash_transparent::{address::TransparentAddress, builder::TransparentBuilder};
        let vault = TransparentAddress::PublicKeyHash([0x11; 20]);
        let owner = TransparentAddress::PublicKeyHash([0x22; 20]);
        let mut builder = TransparentBuilder::empty();
        builder.add_output(&vault, Zatoshis::const_from_u64(420_000)).unwrap();
        builder.add_output(&owner, Zatoshis::const_from_u64(1_000_000)).unwrap();
        let memo = format!("=:{}", "x".repeat(78));
        builder.add_null_data_output(memo.as_bytes()).unwrap();
        let outputs = builder.outputs();
        assert_eq!(outputs.len(), 3);
        assert_eq!(outputs[0].value().into_u64(), 420_000);
        assert_eq!(outputs[0].script_pubkey(), &vault.script().into());
        assert_eq!(outputs[1].script_pubkey(), &owner.script().into());
        assert_eq!(outputs[2].value(), Zatoshis::ZERO);
        let mut script = vec![0x6a, 0x4c, 80]; // canonical OP_RETURN PUSHDATA1
        script.extend_from_slice(memo.as_bytes());
        assert_eq!(outputs[2].script_pubkey().0.0, script);
        let output_sizes: Vec<_> = outputs.iter().map(|output| {
            let mut bytes = vec![];
            output.write(&mut bytes).unwrap();
            bytes.len()
        }).collect();
        assert!(builder.add_null_data_output(&[b'x'; 81]).is_err());
        let fee = FeeRule::standard().fee_required(&ChainType::Mainnet, BlockHeight::from(3_411_499),
            [InputSize::Known(150)], output_sizes, 0, 0, 0, 0).unwrap();
        assert_eq!(fee.into_u64(), 25_000);
    }

    #[test]
    fn amount_and_broadcast_gates_fail_closed() {
        for invalid in [
            "",
            "0",
            "00",
            "01",
            "-1",
            "+1",
            "1.0",
            "18446744073709551616",
        ] {
            assert!(parse_amount(invalid).is_err(), "accepted {invalid:?}");
        }
        assert_eq!(parse_amount("1").expect("one zatoshi"), 1);
        assert!(Network::Mainnet.broadcast_enabled());
    }

    #[test]
    fn recursive_json_wipe_clears_sensitive_strings() {
        let mut value = json!({"seed": "secret", "nested": ["state", 1]});
        zeroize_json(&mut value);
        assert_eq!(value["seed"], "");
        assert_eq!(value["nested"][0], "");
        assert_eq!(value["nested"][1], 1);
    }
}
