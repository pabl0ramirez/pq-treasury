// ===========================================================================
//  Winternitz one-time signatures (WOTS), w = 16, over blake2b-256
// ===========================================================================
//
//  This is the reference implementation the three on-chain verifiers (Pebble,
//  Aiken, Plinth) are checked against. Parameters:
//
//      H       blake2b-256                       (n = 32 bytes)
//      w       16                                (one hex digit per chain)
//      len1    64   digits of the 32-byte message digest, high nibble first
//      len2    3    digits of the checksum       (max 64 * 15 = 960 < 16^3)
//      len     67   chains
//
//      secret key   sk_i                          67 x 32 bytes
//      public key   pk_i = H^15( sk_i )           67 x 32 bytes
//      key hash     H( pk_0 || ... || pk_66 )     32 bytes   <- the vault datum
//      signature    sig_i = H^( d_i )( sk_i )     67 x 32 = 2144 bytes
//
//  where d_0..d_63 are the digits of the message digest and d_64..d_66 the
//  base-16 digits (most significant first) of
//
//      checksum = sum( 15 - d_i  for i in 0..63 )
//
//  A verifier walks each chain the remaining 15 - d_i steps and compares the
//  hash of the 67 ends with the key hash. Forging a second message from one
//  signature needs every digit to move FORWARD along its chain; the checksum
//  makes that impossible, because raising any message digit lowers it.
//
//  A key signs ONE message. Two signatures by the same key reveal, for each
//  chain, the earlier of two positions, and an attacker can then sign any
//  message whose digits are all at or after those. That is a search, not a
//  break of the hash: about 2^61 hashes in the typical case, 2^36 or less
//  one time in ten, and about 2^31 after a third signature. Never sign twice.
// ===========================================================================

import { blake2b_256 } from "@harmoniclabs/crypto";

/** bytes of a hash, a chain element and the key hash */
export const N = 32;
/** the Winternitz parameter: digits are in 0..W-1 */
export const W = 16;
/** chains that sign the message digest */
export const LEN1 = 64;
/** chains that sign the checksum */
export const LEN2 = 3;
/** chains in a key */
export const LEN = LEN1 + LEN2;
/** bytes of a signature */
export const SIG_SIZE = LEN * N;
/** steps from one end of a chain to the other */
export const CHAIN_LEN = W - 1;

export type Bytes = Uint8Array;

export const H = ( bytes: Bytes ): Bytes => blake2b_256( bytes );

export function concat( ...parts: Bytes[] ): Bytes
{
    let len = 0;
    for( const p of parts ) len += p.length;
    const out = new Uint8Array( len );
    let at = 0;
    for( const p of parts ) { out.set( p, at ); at += p.length; }
    return out;
}

/** `H` applied `steps` times */
export function chain( x: Bytes, steps: number ): Bytes
{
    if( !Number.isInteger( steps ) || steps < 0 || steps > CHAIN_LEN )
    throw new RangeError( "chain steps out of range: " + steps );
    let acc = x;
    for( let i = 0; i < steps; i++ ) acc = H( acc );
    return acc;
}

/**
 * The 67 digits a message digest is signed with: its 64 hex digits (high
 * nibble first), then the three hex digits of the checksum.
 */
export function digitsOf( msgDigest: Bytes ): number[]
{
    if( msgDigest.length !== N ) throw new RangeError( "message digest must be 32 bytes" );
    const digits: number[] = new Array( LEN );
    let checksum = 0;
    for( let i = 0; i < N; i++ )
    {
        const hi = msgDigest[i] >> 4;
        const lo = msgDigest[i] & 0x0f;
        digits[ 2 * i ] = hi;
        digits[ 2 * i + 1 ] = lo;
        checksum += 2 * CHAIN_LEN - hi - lo;
    }
    digits[ LEN1 ]     = ( checksum >> 8 ) & 0x0f;
    digits[ LEN1 + 1 ] = ( checksum >> 4 ) & 0x0f;
    digits[ LEN1 + 2 ] = checksum & 0x0f;
    return digits;
}

/** hashes a verifier computes walking the 67 chains of this digest to their ends */
export function verifierChainSteps( msgDigest: Bytes ): number
{
    return digitsOf( msgDigest ).reduce( ( sum, d ) => sum + CHAIN_LEN - d, 0 );
}

/**
 * The most hashes a verifier can be asked to compute, for any digest: 990,
 * reached when every message digit is 0 (checksum 960 = 0x3c0).
 */
export const MAX_VERIFIER_CHAIN_STEPS: number = ( () => {
    let max = 0;
    for( let checksum = 0; checksum <= LEN1 * CHAIN_LEN; checksum++ )
    {
        const steps = checksum // the message chains walk `checksum` steps in total
            + ( CHAIN_LEN - ( ( checksum >> 8 ) & 0x0f ) )
            + ( CHAIN_LEN - ( ( checksum >> 4 ) & 0x0f ) )
            + ( CHAIN_LEN - ( checksum & 0x0f ) );
        if( steps > max ) max = steps;
    }
    return max;
})();

/**
 * How likely each verifier cost is: `pmf[s]` is the probability that the
 * digest of a random message takes exactly `s` chain steps to check.
 *
 * The 64 message digits are uniform, so the checksum is a sum of 64 uniform
 * values in 0..15; the three checksum chains then add what its own digits
 * leave. Mean about 506 steps, standard deviation about 39.
 */
export function chainStepsDistribution(): number[]
{
    // distribution of the checksum: sum of LEN1 values uniform in 0..CHAIN_LEN
    let sum: number[] = [ 1 ];
    for( let digit = 0; digit < LEN1; digit++ )
    {
        const next: number[] = new Array( sum.length + CHAIN_LEN ).fill( 0 );
        for( let s = 0; s < sum.length; s++ )
        {
            if( sum[s] === 0 ) continue;
            const p = sum[s] / W;
            for( let d = 0; d <= CHAIN_LEN; d++ ) next[ s + d ] += p;
        }
        sum = next;
    }
    const pmf: number[] = new Array( MAX_VERIFIER_CHAIN_STEPS + 1 ).fill( 0 );
    for( let checksum = 0; checksum < sum.length; checksum++ )
    {
        const steps = checksum
            + ( CHAIN_LEN - ( ( checksum >> 8 ) & 0x0f ) )
            + ( CHAIN_LEN - ( ( checksum >> 4 ) & 0x0f ) )
            + ( CHAIN_LEN - ( checksum & 0x0f ) );
        pmf[ steps ] += sum[ checksum ];
    }
    return pmf;
}

export interface WotsKeyPair {
    /** 67 secrets of 32 bytes: whoever holds them can sign once */
    secretKey: Bytes[];
    /** 67 chain ends of 32 bytes */
    publicKey: Bytes[];
    /** blake2b-256 of the concatenated public key: what a vault's datum holds */
    publicKeyHash: Bytes;
}

/** the 67 secrets of a key, each `H( seed || i )` */
export function secretKeyFromSeed( seed: Bytes ): Bytes[]
{
    if( seed.length !== N ) throw new RangeError( "key seed must be 32 bytes" );
    const sk: Bytes[] = new Array( LEN );
    for( let i = 0; i < LEN; i++ ) sk[i] = H( concat( seed, Uint8Array.of( i ) ) );
    return sk;
}

export function publicKeyOf( secretKey: Bytes[] ): Bytes[]
{
    assertKey( secretKey, "secret key" );
    return secretKey.map( sk => chain( sk, CHAIN_LEN ) );
}

export function publicKeyHashOf( publicKey: Bytes[] ): Bytes
{
    assertKey( publicKey, "public key" );
    return H( concat( ...publicKey ) );
}

export function keyPairFromSeed( seed: Bytes ): WotsKeyPair
{
    const secretKey = secretKeyFromSeed( seed );
    const publicKey = publicKeyOf( secretKey );
    return { secretKey, publicKey, publicKeyHash: publicKeyHashOf( publicKey ) };
}

/**
 * Signs a 32-byte digest: 67 chain elements, 2144 bytes.
 *
 * ONE signature per key: this function cannot know whether the key was used
 * before. See `VaultKeychain` for the bookkeeping.
 */
export function sign( secretKey: Bytes[], msgDigest: Bytes ): Bytes
{
    assertKey( secretKey, "secret key" );
    const digits = digitsOf( msgDigest );
    return concat( ...secretKey.map( ( sk, i ) => chain( sk, digits[i] ) ) );
}

/** the public key hash a signature of this digest leads to */
export function recoverPublicKeyHash( msgDigest: Bytes, signature: Bytes ): Bytes
{
    if( signature.length !== SIG_SIZE ) throw new RangeError( "signature must be " + SIG_SIZE + " bytes" );
    const digits = digitsOf( msgDigest );
    const ends: Bytes[] = new Array( LEN );
    for( let i = 0; i < LEN; i++ )
    ends[i] = chain( signature.subarray( i * N, ( i + 1 ) * N ), CHAIN_LEN - digits[i] );
    return H( concat( ...ends ) );
}

/** what the on-chain verifiers compute */
export function verify( publicKeyHash: Bytes, msgDigest: Bytes, signature: Bytes ): boolean
{
    if( publicKeyHash.length !== N || msgDigest.length !== N || signature.length !== SIG_SIZE ) return false;
    return eqBytes( recoverPublicKeyHash( msgDigest, signature ), publicKeyHash );
}

export function eqBytes( a: Bytes, b: Bytes ): boolean
{
    if( a.length !== b.length ) return false;
    let diff = 0;
    for( let i = 0; i < a.length; i++ ) diff |= a[i] ^ b[i];
    return diff === 0;
}

function assertKey( key: Bytes[], what: string ): void
{
    if( key.length !== LEN || key.some( k => k.length !== N ) )
    throw new RangeError( what + " must be " + LEN + " elements of " + N + " bytes" );
}

export const toHex = ( b: Bytes ): string => Buffer.from( b ).toString( "hex" );
export const fromHex = ( h: string ): Bytes => new Uint8Array( Buffer.from( h, "hex" ) );
