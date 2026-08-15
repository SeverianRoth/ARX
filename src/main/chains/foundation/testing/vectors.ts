import { isDeepStrictEqual } from 'node:util'

import { ChainAdapterError } from '../errors'

export interface DeterministicVector<TInput, TOutput> {
  name: string
  input: TInput
  expected: TOutput
}

export interface VectorVerificationResult {
  name: string
  deterministic: true
  matchedExpected: true
}

export async function verifyDeterministicVectors<TInput, TOutput>(options: {
  vectors: readonly DeterministicVector<TInput, TOutput>[]
  execute: (input: TInput) => Promise<TOutput> | TOutput
  cloneInput?: (input: TInput) => TInput
  equals?: (left: TOutput, right: TOutput) => boolean
}): Promise<readonly VectorVerificationResult[]> {
  const cloneInput = options.cloneInput ?? ((input: TInput) => structuredClone(input))
  const equals = options.equals ?? isDeepStrictEqual
  const names = new Set<string>()
  const results: VectorVerificationResult[] = []

  for (const vector of options.vectors) {
    if (!vector.name.trim() || names.has(vector.name)) {
      throw new ChainAdapterError(
        'invalid_request',
        'Deterministic vector names must be non-empty and unique'
      )
    }
    names.add(vector.name)
    const first = await options.execute(cloneInput(vector.input))
    const second = await options.execute(cloneInput(vector.input))
    if (!equals(first, second)) {
      throw new ChainAdapterError(
        'verification_failed',
        `Vector ${vector.name} produced non-deterministic output`
      )
    }
    if (!equals(first, vector.expected)) {
      throw new ChainAdapterError(
        'verification_failed',
        `Vector ${vector.name} did not match its expected output`
      )
    }
    results.push({
      name: vector.name,
      deterministic: true,
      matchedExpected: true
    })
  }
  return results
}
