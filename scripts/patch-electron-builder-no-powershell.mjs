import { readFile, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'

const require = createRequire(import.meta.url)
const appBuilderEntry = require.resolve('app-builder-lib')
const collectorPath = join(
  dirname(appBuilderEntry),
  'node-module-collector',
  'nodeModulesCollector.js'
)
const electronGetPath = join(dirname(appBuilderEntry), 'util', 'electronGet.js')
const portableTemplatePath = join(
  dirname(appBuilderEntry),
  '..',
  'templates',
  'nsis',
  'portable.nsi'
)

const originalRunner =
  'const [spawnCommand, spawnArgs] = process.platform === "win32" ? ["powershell.exe", buildPowerShellEncodedArgs(command, args)] : [command, args];'
const patchedRunner = `// ARX shell-free Windows npm runner. electron-builder 26.15.3 otherwise opens powershell.exe.
        const windowsNpmCli = path.join(path.dirname(process.execPath), "node_modules", "npm", "bin", "npm-cli.js");
        if (process.platform === "win32" && execName.toLowerCase() !== "npm") {
            throw new Error(\`Unsupported shell-free package manager: \${execName}\`);
        }
        const [spawnCommand, spawnArgs] = process.platform === "win32" ? [process.execPath, [windowsNpmCli, ...args]] : [command, args];`

const originalSpawnOptions = `const child = childProcess.spawn(spawnCommand, spawnArgs, {
                cwd,
                // Package manager invocations do not need signing/publishing credentials.`
const patchedSpawnOptions = `const child = childProcess.spawn(spawnCommand, spawnArgs, {
                cwd,
                windowsHide: true,
                // Package manager invocations do not need signing/publishing credentials.`

let source = await readFile(collectorPath, 'utf8')
const alreadyPatched =
  source.includes('const windowsNpmCli = path.join') &&
  source.includes('[process.execPath, [windowsNpmCli, ...args]]') &&
  source.includes('windowsHide: true')

if (!alreadyPatched) {
  if (!source.includes(originalRunner) || !source.includes(originalSpawnOptions)) {
    throw new Error(
      'electron-builder node-module collector changed; refusing an unverified patch'
    )
  }
  source = source
    .replace(originalRunner, patchedRunner)
    .replace(originalSpawnOptions, patchedSpawnOptions)
  await writeFile(collectorPath, source, 'utf8')
}

// electron-builder's atomic tool-cache promotion can report EXDEV on Windows
// when a profile/cache directory crosses a reparse or volume boundary. The
// extracted bytes are already verified; copy-then-remove is the standard safe
// fallback for exactly that filesystem error.
const originalCachePromotion = '        await fs.rename(tmpDir, dir);'
const patchedCachePromotion = `        try {
            await fs.rename(tmpDir, dir);
        }
        catch (error) {
            if (error?.code !== "EXDEV") {
                throw error;
            }
            await fs.cp(tmpDir, dir, { recursive: true, force: true });
            await fs.rm(tmpDir, { recursive: true, force: true });
        }`

let electronGetSource = await readFile(electronGetPath, 'utf8')
if (!electronGetSource.includes(patchedCachePromotion)) {
  if (!electronGetSource.includes(originalCachePromotion)) {
    throw new Error(
      'electron-builder archive cache promotion changed; refusing an unverified patch'
    )
  }
  electronGetSource = electronGetSource.replace(
    originalCachePromotion,
    patchedCachePromotion
  )
  await writeFile(electronGetPath, electronGetSource, 'utf8')
}

// The stock portable launcher tries to remove its extracted application only
// once, immediately after the Electron browser process exits. Renderer/GPU
// shutdown or an antivirus scan can still hold ARX.exe or a DLL briefly, which
// leaves hundreds of megabytes behind. Retry for a bounded period. A stable
// `portable.unpackDirName` also lets the next launch recover a tree left by an
// abrupt process kill; fail closed rather than overwrite a still-running copy.
const originalPortablePreparation = `  RMDir /r $INSTDIR
  SetOutPath $INSTDIR`
const patchedPortablePreparation = `  StrCpy $R1 0
  arxPrepareRuntime:
    RMDir /r $INSTDIR
    IfFileExists "$INSTDIR\\*.*" 0 arxRuntimeReady
    IntOp $R1 $R1 + 1
    IntCmp $R1 60 arxRuntimeBusy arxRuntimeWait arxRuntimeBusy
  arxRuntimeWait:
    Sleep 250
    Goto arxPrepareRuntime
  arxRuntimeBusy:
    MessageBox MB_OK|MB_ICONEXCLAMATION "ARX is already running or its previous runtime is still closing. Try again in a moment."
    SetErrorLevel 32
    Quit
  arxRuntimeReady:
    SetOutPath $INSTDIR`

const originalPortableCleanup = `  SetOutPath $EXEDIR
\tRMDir /r $INSTDIR
SectionEnd`
const patchedPortableCleanup = `  SetOutPath $EXEDIR
  StrCpy $R1 0
  arxCleanupRuntime:
    RMDir /r $INSTDIR
    IfFileExists "$INSTDIR\\*.*" 0 arxCleanupDone
    IntOp $R1 $R1 + 1
    IntCmp $R1 60 arxCleanupDeferred arxCleanupWait arxCleanupDeferred
  arxCleanupWait:
    Sleep 250
    Goto arxCleanupRuntime
  arxCleanupDeferred:
    DetailPrint "ARX portable runtime cleanup deferred until the next launch."
  arxCleanupDone:
    Nop
SectionEnd`

let portableTemplate = await readFile(portableTemplatePath, 'utf8')
const portableAlreadyPatched =
  portableTemplate.includes('arxPrepareRuntime:') &&
  portableTemplate.includes('arxCleanupRuntime:')

if (!portableAlreadyPatched) {
  if (
    !portableTemplate.includes(originalPortablePreparation) ||
    !portableTemplate.includes(originalPortableCleanup)
  ) {
    throw new Error(
      'electron-builder portable template changed; refusing an unverified cleanup patch'
    )
  }
  portableTemplate = portableTemplate
    .replace(originalPortablePreparation, patchedPortablePreparation)
    .replace(originalPortableCleanup, patchedPortableCleanup)
  await writeFile(portableTemplatePath, portableTemplate, 'utf8')
}
