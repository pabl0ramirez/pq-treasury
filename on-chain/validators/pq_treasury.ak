//// Quantum-safe treasury: a spender and admin script for the smart wallet.
////
//// `seed` is the output the wallet's creation spends, so each treasury has
//// its own script hash and the credential can be registered only once, in
//// that transaction.

use cardano/address.{Credential, Script}
use cardano/certificate.{Certificate}
use cardano/transaction.{OutputReference, Transaction}
use pq_treasury/rules
use pq_treasury/types.{PqRedeemer}

validator pq_treasury(seed: OutputReference) {
  withdraw(redeemer: PqRedeemer, account: Credential, self: Transaction) {
    expect Script(own_hash) = account
    rules.authorize(seed, own_hash, redeemer, self)
  }

  publish(_redeemer: Data, certificate: Certificate, self: Transaction) {
    rules.publish_ok(seed, certificate, self)
  }

  else(_) {
    fail
  }
}
