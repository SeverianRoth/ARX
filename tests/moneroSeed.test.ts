import { describe, expect, it } from 'vitest'

import {
  moneroLegacySeedFromMnemonic
} from '../src/main/chains/monero/seed'

const CAKE_VECTORS = [
  {
    mnemonic:
      'meadow tip best belt boss eyebrow control affair eternal piece very shiver',
    account0:
      'tasked eight afraid laboratory tail feline rift reinvest vane cafe bailed foggy dormant paper jigsaw king hazard suture king dapper dummy jolted dating dwindling king',
    account1:
      'palace pairing axes mohawk rekindle excess awful juvenile shipped talent nibs efficient dapper biggest swung fight pact innocent emerge issued titans affair nearby noises emerge'
  },
  {
    mnemonic:
      'color ranch color remove subway public water embrace before begin liberty fault',
    account0:
      'somewhere problems gauze gigantic intended foxes upcoming saved waffle pipeline lurk bogeys empty wipeout abbey italics novelty tucks rafts elite lunar obnoxious awful bugs elite',
    account1:
      'playful toxic wildly eluded mesh fainted february mugged maps repent vigilant hitched seventh threaten clue fetches sample diet number alkaline future cottage tuition vegan alkaline'
  }
] as const

describe('Cake-compatible Monero recovery', () => {
  for (const vector of CAKE_VECTORS) {
    it(`derives account zero for ${vector.mnemonic.split(' ')[0]}`, () => {
      expect(moneroLegacySeedFromMnemonic(vector.mnemonic)).toBe(
        vector.account0
      )
    })

    it(`derives account one for ${vector.mnemonic.split(' ')[0]}`, () => {
      expect(moneroLegacySeedFromMnemonic(vector.mnemonic, 1)).toBe(
        vector.account1
      )
    })
  }

  it('rejects an account index outside the hardened BIP32 range', () => {
    expect(() =>
      moneroLegacySeedFromMnemonic(CAKE_VECTORS[0].mnemonic, 0x8000_0000)
    ).toThrow('Monero account index is invalid')
  })
})
