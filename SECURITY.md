# Security

PQ Treasury is hackathon code on the Cardano preprod test network. It has not
been audited. Do not hold real funds with it.

This page lists what the contract refuses, the test that proves each refusal,
the line of the contract that does the refusing, and what we know it does not
protect against.

## Where the rules live

| File | What it holds |
|---|---|
| [on-chain/validators/pq_treasury.ak](on-chain/validators/pq_treasury.ak) | The validator. It hands every check to the rules library |
| [on-chain/lib/pq_treasury/rules.ak](on-chain/lib/pq_treasury/rules.ak) | Every rule for pay, queue, execute, cancel, emergency, close, create, deposit |
| [spec/pq_treasury.md](spec/pq_treasury.md) | The specification, its [invariants](spec/pq_treasury.md#invariants) and its [stated limits](spec/pq_treasury.md#limits-stated) |

## Fourteen attacks, sent to a preprod node

Each attack is a transaction a dishonest signer, submitter or outsider could build.
[off-chain/scripts/attacks-preprod.ts](off-chain/scripts/attacks-preprod.ts)
builds each one with our off-chain library and valid keys, evaluates it
locally (the failure is recorded), signs it anyway and submits it to a preprod
node. The node's full reply is recorded in
[deployments/preprod-attacks.json](deployments/preprod-attacks.json), along with
the honest transactions around each attack, which land and link to the explorer.

Attacks 1 to 7 and 10 to 13 also run on a local devnet in
[off-chain/src/pq/treasury.integration.test.ts](off-chain/src/pq/treasury.integration.test.ts).
There the builder's script evaluation refuses each one before it is submitted,
and the test fails unless that refusal comes from the script.

| # | Attack | Refused by | Aiken test |
|---|---|---|---|
| 1 | Deposit 10 ADA and a token of the sender's own policy, minted in the same transaction. About 80 such policies would put every later spend over the per-transaction budget and lock the treasury for good (found in the second review, round two) | This script is the wallet's one depositor ([`only_depositor`](on-chain/lib/pq_treasury/rules.ak#L385) at creation) and a deposit may add nothing but lovelace ([`assets.without_lovelace`](on-chain/lib/pq_treasury/rules.ak#L546)) | `deposit_adding_a_token_refused`, `create_without_this_script_as_depositor_refused` |
| 2 | Deposit 5 ADA | [`>= min_deposit_lovelace`](on-chain/lib/pq_treasury/rules.ak#L549), 10 ADA | `deposit_below_the_minimum_refused` |
| 3 | Pay 40 ADA to an output with no tag, so two payouts in one transaction could count the same output (found in our own review on 11 December) | [`paid_out`](on-chain/lib/pq_treasury/rules.ak#L310) requires the recipient's output to carry the wallet input's reference as its inline datum | `pay_with_untagged_output_refused`, and the tests in [double_satisfaction.test.ak](on-chain/lib/pq_treasury/double_satisfaction.test.ak) |
| 4 | Drain the wallet through Close, using a payment approval signed by one signer | A payment needs the wallet to carry on, so [`continuation`](on-chain/lib/pq_treasury/rules.ak#L447) expects exactly one continuing wallet output, which a close leaves none of, and [`is_spend(wallet_spend)`](on-chain/lib/pq_treasury/rules.ak#L449) ties the approval to a plain spend | `pay_paired_with_wallet_close_refused` |
| 5 | Pay 150 ADA with one signature when one signature allows 100 a day | [`spent <= cap`](on-chain/lib/pq_treasury/rules.ak#L455), with the cap picked by the number of signatures | `pay_over_allowance_with_one_signature_refused` |
| 6 | Execute a queued 800 ADA payout before its delay has passed | [`lower(self) >= ready_at`](on-chain/lib/pq_treasury/rules.ak#L494) | `execute_before_the_delay_refused` |
| 7 | Pay 10 ADA while the emergency switch is raised | [`!state.emergency`](on-chain/lib/pq_treasury/rules.ak#L450) | `pay_in_emergency_refused` |
| 8 | Pay with a key that already signed a landed payment, from a second copy of the signer's keys, as on a device restored from an old backup | [`s.leaf >= unused_from`](on-chain/lib/pq_treasury/rules.ak#L183), the chain's next key index for that signer | `pay_with_an_already_used_key_refused` |
| 9 | Pay 10 ADA with two signatures and a validity range opened two days back. Before the fix, a signer could date payments back to the start of each idle day and collect each day's allowance at once (found in the second review, round one) | [`upper(self) - now <= max_window_ms`](on-chain/lib/pq_treasury/rules.ak#L454), at most 10 minutes | `pay_dated_back_into_an_idle_period_refused`, `pay_with_a_window_one_ms_too_wide_refused` |
| 10 | Queue a close, with two valid signatures, to a script address (the treasury's own wallet here, as one might to move to a new treasury). The close output carries the payout tag as its datum, so a script could never spend it and everything would be locked (found in the second review, round three) | [`key_address(recipient)`](on-chain/lib/pq_treasury/rules.ak#L471) in `Queue` | `queue_close_to_a_script_address_refused`, `queue_payout_to_a_script_address_refused`, `pay_to_a_script_address_refused` |
| 11 | Queue a close to the thief's own address with key 1000 of two signers whose secrets were stolen, the first of the keys kept for cancelling. Before the fix a thief signed with key 1023, which moved each signer's next key index to the end of its tree, so the rightful holders had no key left to cancel with (found in the second review, round four) | [`leaf_allowed(action, s.leaf)`](on-chain/lib/pq_treasury/rules.ak#L184), which lets only `Cancel` use the last 24 keys | `queue_with_a_reserved_key_refused`, `queue_with_the_last_key_of_the_tree_refused`, `pay_with_a_reserved_key_refused`, `cancel_with_a_reserved_key_after_a_thief_queued` |
| 12 | Deposit 10 ADA while a queued payout waits. A thief who queued a close could keep moving the wallet output this way, so a cancel signed against the old output never landed before the delay ran out, and the close then took the deposits too (found in the second review, round five) | [`expect None = state.pending`](on-chain/lib/pq_treasury/rules.ak#L536) in `Deposit`, and a cancel's signatures name the queued item, not the wallet output ([`signed_over`](on-chain/lib/pq_treasury/rules.ak#L135)) | `deposit_while_an_item_waits_refused`, `cancel_after_the_wallet_output_moved`, `cancel_signed_over_the_wallet_output_refused` |
| 13 | Pay 10 ADA, with one valid signature, while a queued payout waits. With deposits closed, a thief holding stolen signers could still move the wallet output with tiny payments and race the cancel the same way (found in the second review, round six) | [`expect None = state.pending`](on-chain/lib/pq_treasury/rules.ak#L433) in `Pay` | `pay_while_an_item_waits_refused`, `pay_with_nothing_queued_control` |
| 14 | Raise the emergency switch, with two valid signatures, while a queued payout waits. It moved the wallet output, and signed with a stolen signer's higher key it made that signer's cancel signature stale (found in the second review, round seven) | [`state.pending == None`](on-chain/lib/pq_treasury/rules.ak#L563) in `RaiseEmergency` | `emergency_while_an_item_waits_refused` |

### The preprod run, 2026-12-13, on the current contract

closed at the end. Every refused row is the preprod node's own reply,
`ConwayUtxowFailure (UtxoFailure (UtxosFailure (ValidationTagMismatch (IsValid True) (FailedUnexpectedly (PlutusFailure ...`,
and each reply names this run's `pq_treasury` script (hash `91f3fc83fcad3d3e74a021306de1a600bad212306ccd7540c5110983`). The full replies are in
[deployments/preprod-attacks.json](deployments/preprod-attacks.json). The hash in a refused row is the hash of the signed
transaction the node turned away. It never reached a block, so it has no explorer page. The node's reply names the
script that failed, not the line; the line in the table above comes from the Aiken tests for the same attack.
14 attacks refused, 15 honest transactions landed, among them a queued payment cancelled by two signers.

| Step | Result | Transaction |
|---|---|---|
| fund the member account | landed | [`ef705a3eb623e229…`](https://preprod.cardanoscan.io/transaction/ef705a3eb623e2292b498dd0d4aa05665e164bf9d409c8701f220efe02158eb2) |
| settings (member floor 1 of 1) | landed | [`ea59b1dd91a3c32d…`](https://preprod.cardanoscan.io/transaction/ea59b1dd91a3c32dbef3d4a6951710fd60e6614854549ea23f732e651b99a146) |
| prepare (register the script) | landed | [`aacf233005ad98f9…`](https://preprod.cardanoscan.io/transaction/aacf233005ad98f944d5904ac4100b3653f4c45965635236f7a55d5f9b4fd0ac) |
| publish reference scripts | landed | [`3ff51bf99e72b728…`](https://preprod.cardanoscan.io/transaction/3ff51bf99e72b728684a99bece1904ee4b7fe994db154e6ca751b2e6e94b9e1f) |
| create (approve, re-register, mint) | landed | [`cb2f4a4ab685ec21…`](https://preprod.cardanoscan.io/transaction/cb2f4a4ab685ec21b9e720b1a3320b0d2c6a06a3c870c0defbd430befc170fcc) |
| deposit 1200 ADA | landed | [`46b530ae5570b1f4…`](https://preprod.cardanoscan.io/transaction/46b530ae5570b1f45933d66614c1db8d48547300450a50f2bfb199d8fc7c66dd) |
| **Attack.** deposit 10 ADA and a token of the sender's own (junk-token lock) | refused by the node, `PlutusFailure` | `6bf403573f48f70c…`, never on chain |
| **Attack.** deposit 5 ADA (below the 10 ADA minimum) | refused by the node, `PlutusFailure` | `b4865cc3de4ba825…`, never on chain |
| pay 40 ADA, 1 signature | landed | [`4b3115a68cd844ab…`](https://preprod.cardanoscan.io/transaction/4b3115a68cd844ab59ffd9b512f15db2ad351e2dcd8cf45edca709071f810768) |
| **Attack.** pay 40 ADA to an output that is not tagged (shared-output attack) | refused by the node, `PlutusFailure` | `1948f89fa08124d9…`, never on chain |
| **Attack.** drain the wallet through Close with a 1-signature payment approval | refused by the node, `PlutusFailure` | `7024602fd557fde3…`, never on chain |
| **Attack.** pay 150 ADA with 1 signature (over the allowance) | refused by the node, `PlutusFailure` | `46c676a163dfe6de…`, never on chain |
| **Attack.** pay 40 ADA reusing signer 1's spent key 0 (key reuse) | refused by the node, `PlutusFailure` | `0ee34002dc8837ff…`, never on chain |
| **Attack.** pay 10 ADA, 2 signatures, validity range opened two days back (backdating) | refused by the node, `PlutusFailure` | `2ed17be6f4cbef79…`, never on chain |
| pay 150 ADA, 2 signatures | landed | [`b96bbd8aba848537…`](https://preprod.cardanoscan.io/transaction/b96bbd8aba848537400b8800b79ddbf1840b954620e8f8b141c55a43c55eddd4) |
| queue 800 ADA (2 of 3) | landed | [`14c83052a973e9f8…`](https://preprod.cardanoscan.io/transaction/14c83052a973e9f8e3bc816c31f6cd76085bfd1375dfc4177895e659841eac36) |
| **Attack.** execute the queued 800 ADA before its delay | refused by the node, `PlutusFailure` | `38c91926c694a658…`, never on chain |
| execute 800 ADA after the delay | landed | [`2732689064ebca0c…`](https://preprod.cardanoscan.io/transaction/2732689064ebca0ce6ee2af4058da6fbfaa3d9b8a691891498357b1e421b1ee8) |
| queue 300 ADA (2 of 3) | landed | [`aca01d95ff479ca8…`](https://preprod.cardanoscan.io/transaction/aca01d95ff479ca84bd6c34ed5f597f1e9d19f8a79f281be2b4ccb42936b0909) |
| **Attack.** deposit 10 ADA while a queued payout waits (to keep its cancel from landing) | refused by the node, `PlutusFailure` | `f4aff9a742fd0bbe…`, never on chain |
| **Attack.** pay 10 ADA while a queued payout waits (to keep its cancel from landing) | refused by the node, `PlutusFailure` | `444e2c6558742286…`, never on chain |
| **Attack.** raise the emergency while a queued payout waits (to keep its cancel from landing) | refused by the node, `PlutusFailure` | `ea80436eaff84035…`, never on chain |
| cancel the queued 300 ADA (2 of 3) | landed | [`dc4ffc6b86df52ae…`](https://preprod.cardanoscan.io/transaction/dc4ffc6b86df52ae4ef94feee877341832f1dfaf0089843ff8aa44ac55a2efc0) |
| raise the emergency switch (2 of 3) | landed | [`a1ac610d69a1b817…`](https://preprod.cardanoscan.io/transaction/a1ac610d69a1b81746cf0f3cbf9592adb96b05e4f9d1f0f734cd17726b2cab4f) |
| **Attack.** pay 10 ADA while the emergency switch is raised | refused by the node, `PlutusFailure` | `4940031efe25beef…`, never on chain |
| **Attack.** queue a close to a script address (2 of 3) | refused by the node, `PlutusFailure` | `352f3889f6dfa48e…`, never on chain |
| **Attack.** queue a close with each signer's first reserved key (use up their keys) | refused by the node, `PlutusFailure` | `c793014a06d4a82c…`, never on chain |
| queue close to the payee (2 of 3) | landed | [`7918a5b72cc217d0…`](https://preprod.cardanoscan.io/transaction/7918a5b72cc217d0dda7f15c1871fe9701facc38da3eae3eb8a46270a232cc97) |
| execute close | landed | [`e56cc2e75cd76f1c…`](https://preprod.cardanoscan.io/transaction/e56cc2e75cd76f1cac6aca9b3b196b00afb40cb40aea81509ffa363045a88990) |

Earlier runs on contracts before the 12 December fixes are kept as
[deployments/preprod-attacks-run1.json](deployments/preprod-attacks-run1.json) (five attacks) and
[deployments/preprod-attacks-run2.json](deployments/preprod-attacks-run2.json) (six), with replies cut at 1,500 characters, and
[deployments/preprod-attacks-run3.json](deployments/preprod-attacks-run3.json) (seven, after round one of the review) and
[deployments/preprod-attacks-run4.json](deployments/preprod-attacks-run4.json) (nine, after round two, before round three) and
[deployments/preprod-attacks-run5.json](deployments/preprod-attacks-run5.json) (ten, after round three, before round four).
The run above is also kept as [deployments/preprod-attacks-run6.json](deployments/preprod-attacks-run6.json).

## Found in a second review, 12 and 13 December 2026

A second review pass was given the contract, the off-chain library and the
app, and none of our conclusions, and asked to attack them. It ran eleven times, once
on the contract as it was and again after each round of fixes. Each
finding that reached the contract was reproduced with an Aiken test before
anything changed.

### Round one

| Finding | Status | Test |
|---|---|---|
| After idle days, one signer could date payments back to each idle day's start and collect every idle day's allowance at once | Fixed. A payment's validity range may span at most 10 minutes, and a period must be longer than that | `pay_dated_back_into_an_idle_period_refused`, `pay_with_a_window_one_ms_too_wide_refused`, `period_no_longer_than_the_window_is_invalid`, attack 9 above |
| A state could list one signer's root twice, so one key counted as two signers and could sign twice | Fixed. Every root in a state must differ | `duplicate_root_is_invalid`, `duplicate_root_cannot_be_created` |
| Anyone can build a wallet of their own that names this script, with a close already queued, run it, and with it unregister this script's credential. No funds can be taken from the wallet, but every spend then fails until someone registers the credential again, and whoever does pays the ledger's deposit, which the attacker collects on the next round | Not fixed in round one, then fixed in round seven, when it turned out to block the signers' cancel (see round seven). This script still cannot tell its own wallet from such a wallet, but outside creation it now approves an unregistration only when the same transaction registers the credential again | see round seven |

### Round two

| Finding | Status | Test |
|---|---|---|
| The wallet had no depositor, so the library accepted any deposit. Anyone could add tokens of their own policy for a few ADA until every later spend ran out of budget (about 80 policies against preprod's 17.5 million memory units), locking the treasury for good | Fixed. This script is the wallet's one depositor from creation and approves a deposit only if it adds lovelace and nothing else, at least 10 ADA | the eight `deposit_*` tests, `create_without_this_script_as_depositor_refused`, `create_with_a_second_depositor_refused`, attacks 1 and 2 above |
| A rewrite of the rules (`AdminUpdate`) could never run. The wallet library keeps a listed spender's data unchanged across an update, and a rewrite has to change this script's state. We had written that signers are rotated, and the emergency switch lowered, with a rewrite; neither was ever possible | Fixed by refusing what cannot run. A rewrite is never queued, and our documents now say what holds. To rotate signers or change limits, close the treasury through the vault and create a new one | `queue_a_rewrite_refused`, `execute_a_queued_rewrite_refused` |
| A deposit moves the wallet output, and each signature names one wallet output, so a stream of deposits keeps signed actions from landing and uses up one-time keys | Made costly, not removed. Each deposit must add 10 ADA, which stays in the treasury. Signers sign again against the new output | `deposit_below_the_minimum_refused` |
| The script's credential is public before the wallet exists, so anyone can register it first and stall the creation step | Stated. No funds are at risk; the creator starts again with a new seed | none |
| A period starts at the payment's lower bound, which may be up to 10 minutes before the real time, so one period can end up to 10 minutes early | Stated. The gain is at most one allowance, once | none |

### Round three

Nothing that takes funds. Two findings changed the contract.

| Finding | Status | Test |
|---|---|---|
| A payout or close output carries the payout tag as its datum, so a close paid to another treasury's wallet, as our own spec then advised for rotation, would land where nothing can ever spend it | Fixed. `Pay` and `Queue` accept key addresses only, the app refuses script addresses, and the spec now says to close to a key address and deposit from there | `pay_to_a_script_address_refused`, `queue_payout_to_a_script_address_refused`, `queue_close_to_a_script_address_refused` |
| The chain accepted any number of signers. With six or more, a cancel (or, with a high vault threshold, a queue) needs more signatures than fit in a transaction, so it could never land | Fixed. A treasury has at most five signers | `six_signers_is_invalid`, `five_signers_is_valid` |
| Limits are per period, not a sliding window, so one signer could pay 100 ADA just before a period ends and 100 more just after. Our copy said "up to 100 ADA a day" | Copy corrected to "per daily period", with the boundary stated | none |
| The client marked a one-time key used before checking that the action could pass, so a refused attempt used up a key | Fixed in the client. It checks the action and fetches everything before any key is marked. Round eleven narrowed what this covers | none |
| The reference-script outputs sit at this script's address, where nothing can spend them, while a comment and the spec said their owner could | Corrected. Their minimum coin, about 60 tADA per treasury, stays locked | none |
| The client always withdraws 0 from the script's reward account. If anyone makes that balance non-zero, the client's transactions fail until it reads and withdraws it | Stated, and worse than stated. Round nine showed a thief could use it to block the cancel. Fixed in the client in round nine | see round nine |
| Deposits can delay a cancel during the vault wait, as they can any signed action | Stated in invariant 3, then fixed in round five | `deposit_while_an_item_waits_refused` |

### Round four

Nothing that takes funds without the keys the policy asks for. One finding changed the contract and one changed how a treasury is created.

| Finding | Status | Test |
|---|---|---|
| A thief holding the secrets of `m_vault` signers and the member key could queue a close to itself with each signer's last key. Their next key indexes then reached the end of the tree, so the rightful holders of those signers could not sign the cancel, and the close would run after the delay | Fixed. The last 24 keys of every signer sign only a cancel. Every other action must use a key below 1000 | the four tests of attack 11 above, attack 11 itself |
| The Settings instance that holds the Ed25519 floor was controlled by the member key with no delay. Whoever held that key could close the instance at once, and every later spend would fail | Fixed in how a treasury is created. The instance is sealed. Its propose and apply key is made at creation, signs the launch and is thrown away, so nobody can change or close the floor afterwards | none (the Settings script is the library's); the creation record names the seal key, which is not the member key |
| The landing page said one signer's keys alone could not be used up by a thief | Corrected | none |

### Round five

One finding let a thief run a queued close past the rightful signers' cancel, so it could take everything. It changed the contract, and so did one more; the others changed the client or our stated limits.

| Finding | Status | Test |
|---|---|---|
| A thief holding the secrets of `m_vault` signers and the member key queues a close to itself, then keeps moving the wallet output with deposits (or small payments) faster than the rightful signers can sign against it. Every signature named the wallet output, so each cancel went stale before it landed, and once the delay ran out the close took everything, the thief's deposits included | Fixed. A cancel's signatures name the queued item, so moving the wallet output no longer makes them stale; they still sign once, since each key must sit at or above its signer's next index. No deposit lands while an item waits | `cancel_after_the_wallet_output_moved`, `cancel_signed_over_the_wallet_output_refused`, `cancel_signed_over_another_item_refused`, `deposit_while_an_item_waits_refused`, `a_cancel_names_the_same_queued_item` (parity with the client), attack 12 above |
| A vault threshold of 1 was accepted. Then one stolen signer and the member key could queue a close that only all n signers could cancel | Fixed. The vault needs at least two signers | `a_vault_threshold_of_one_is_invalid` |
| The client sent the sealed Settings, the script registration and the reference outputs before checking the policy, so a policy the contract refuses failed only at the last step, after funds were locked for good | Fixed in the client. It checks every rule of `state_valid` first | off-chain `stateProblem` tests |
| A thief holding one signer's secret and the member key can use up that signer's ordinary keys, in one payment signed with key 999, since a signer may skip ahead, so only its cancel keys remain. With enough signers stolen that way the owners can no longer queue, so funds are frozen, not taken | Stated. This holds for any one-time key scheme with spending tiers; the remedy is to close through the vault while enough signers have keys | none |

### Round six

Round five's fix was incomplete, and the review said so.

| Finding | Status | Test |
|---|---|---|
| With deposits closed, the same thief could move the wallet output with one-lovelace payments signed by its stolen signers, racing the cancel exactly as before, and a payment signed with a higher key of a stolen signer made an ordinary-key cancel signature for that signer stale | Fixed. No payment lands while an item waits. While one waits, only a cancel, running it once ready, and raising the emergency switch once can move the wallet output | `pay_while_an_item_waits_refused`, `pay_with_nothing_queued_control`, attack 13 above |
| Our stated limit said a thief uses up a stolen signer's keys with small payments, one key each. One payment with key 999 does it, since a signer may skip ahead | Corrected | none |

The review checked round five's change and found it sound. A cancel signature lands once, fits only the item it names and only this treasury, and cannot be combined with any other action in a transaction.

### Round seven

The review returned BLOCK, with a way past the cancel that needed no mempool race against our own client.

| Finding | Status | Test |
|---|---|---|
| The round-one limit was worse than stated. Anyone, with no keys, could build a wallet naming this script, run a close on it and leave this script's credential unregistered. From then on every spend, the signers' cancel included, failed at the ledger. A thief who had queued a close could do this, wait out the delay, register the credential again and run the close. Our client had no step to register it again, and each failed cancel used up a one-time key | Fixed. Outside creation the script approves an unregistration only when a registration of the credential follows it in the same transaction, so the credential ends every transaction registered. A real close leaves the new deposit, about 2 ADA, locked | `unregister_beside_a_close_without_registering_again_refused`, `register_again_beside_a_close`, `register_before_the_unregister_refused`, `register_beside_a_wallet_without_unregistering_refused` |
| Raising the emergency switch while an item waits moved the wallet output, and signed with a stolen signer's higher key it made that signer's ordinary-key cancel signature stale, once | Fixed. No emergency is raised while an item waits. While one waits only its cancel, or running it once ready, can spend the wallet | `emergency_while_an_item_waits_refused`, attack 14 above |
| The client signs a cancel afresh on every attempt, so repeated failures use up a stolen signer's reserved keys | Stated. With the two fixes above nothing but the item's own cancel or its run can spend the wallet while it waits, so a cancel no longer fails repeatedly for an attacker's reason. Round nine found one more such reason, the reward account, now fixed in the client | none |

### Round eight

The review returned BLOCK again. Round seven's fix was incomplete.

| Finding | Status | Test |
|---|---|---|
| The round-seven check asked only that some registration follow the first unregistration, so a transaction with `[unregister, register, unregister]` of this script's credential passed every check and left it unregistered, which reopened round seven for anyone with no keys | Fixed. Among the certificates that touch this credential, the first must be an unregistration and the last a registration, the same rule as the library's own registration checks. Creation uses the same rule | `unregister_register_unregister_refused`, `register_inside_unregister_register_unregister_refused`, `a_longer_chain_that_ends_unregistered_refused`, `a_longer_chain_that_ends_registered`, `other_scripts_certificates_do_not_count` |
| The off-chain close states a refund equal to the current key deposit. If governance changes the key deposit between creation and the close, the builder must state the deposit actually held | Stated, not tested on a node | none |

Apart from these the review found no way to spend the wallet, or make the cancel fail, while an item waits.

### Round nine

The review returned REVISE. It found no fault in the contract, and one in our client that broke a claim we had made.

| Finding | Status | Test |
|---|---|---|
| Anyone can pay into the script's reward account. A stake pool may name it as its reward account, and the pool's deposit is paid into it when the pool retires. The ledger then accepts a withdrawal only of the whole balance, and our client always withdrew 0. A thief holding `m_vault` signer secrets and the member key could queue a close just before that epoch boundary. Every cancel the client built would then be refused until the close was ready, each attempt using up keys, and the thief would run the close withdrawing the balance, getting its deposit back. Our spec said such a thief could not get past the rightful cancel | Fixed in the client. Every action reads the balance from the chain provider before any key is used and withdraws all of it. A provider that cannot report it is an error, never a guess of 0. The contract needed no change, since it never reads the amount. The ledger behaviour comes from the ledger rules; we have not yet run it on a node with a non-zero balance | `cancel_withdrawing_a_reward_balance`, and the off-chain tests "approvals withdraw the whole reward balance" and "TreasuryClient.rewards" |

The review also checked every certificate kind that can name this script, votes, proposals and duplicate certificates, and found each refused or harmless.

### Round ten

The review returned REVISE. It found no new way to take funds or to stop the cancel under today's ledger, and four problems around round nine's fix.

| Finding | Status | Test |
|---|---|---|
| CIP-159, planned for the next ledger era, lets anyone pay into a reward account in any block. A thief could then move the balance every block, and the round-nine attack would return in a form no client can beat, since the approval is a Plutus V3 withdrawal that must take the whole balance | Stated as a limit. Not possible on preprod or preview today (protocol 11). The approval must move to a form that may withdraw less before a network adopts that era | none |
| The client read an outage as a balance of 0 when the error text merely contained "404" or "not found", and read a missing balance field as 0. Koios has announced it will remove the field Mesh reads | Fixed. Only an HTTP 404 status counts as an account never seen, and an answer without a balance is an error | `unseenAccount` and `TreasuryClient.rewards` tests |
| Each refused cancel signed again and used up a key per signer, though the signatures cover neither the withdrawal amount nor the validity range. A thief who can move the balance once per epoch could wear down a signer's 24 reserved keys | Fixed, within a limit found in round eleven. When the ledger refuses an action only because the balance moved, the client re-reads it and sends the same signatures again, up to five times 30 seconds apart. Past that the keys stay spent | `refusedForWithdrawal` and `withdrawalRetry` tests |
| The transaction builders default the reward balance to 0, and the attack script and devnet test never pass it. They are right only because their accounts are fresh | Stated. The client always passes it | none |

### Round eleven

The review returned REVISE. It found no way to take funds or to stop the cancel, and four ways the client could still use a one-time key on a transaction that could not land.

| Finding | Status | Test |
|---|---|---|
| A payment with no recipient address was refused only after the signers had signed | Fixed. It is refused before signing | devnet client test |
| A payment larger than the wallet was refused only when the transaction was built, after signing | Fixed. The client runs the treasury's own checks on the transaction's parts with stand-in signatures before anyone signs. Failures only the full build finds (too little coin left in the wallet output, too little in the member's wallet for the fee or collateral) still come after signing and cost one key per signer | none for this case; the devnet policy cannot reach it |
| With several signers, each was checked and signed in turn, so a missing or wrong keychain for a later signer cost the earlier ones a key | Fixed. Every signer is checked, and its key chosen, before any signs | `collectSignatures` test and devnet client test |
| The round-ten retry ended at once if re-reading the balance failed, and after its last attempt the keys stay spent | The failed re-read now counts as an attempt. The ceiling is stated. If the balance keeps moving, or a provider keeps failing, for longer than five attempts 30 seconds apart, the next attempt signs with new keys. A provider whose wrong path answers 404 reads as a balance of 0 and reaches the same ceiling | `withdrawalRetry` tests |

## Other refusals covered by tests

`aiken check` in `on-chain/` runs 138 checks, 131 of them for the treasury and 7 for the gift card the project template generated. The refusals they cover include these.

- **One-time keys.** A payment that reuses a key, does not move the signer's
  key index forward, uses a key past the signer's tree, or uses one of the
  24 keys kept for cancelling is refused
  (`pay_with_an_already_used_key_refused`, `pay_that_does_not_advance_the_key_refused`,
  `pay_with_a_leaf_past_the_tree_refused`).
- **Signatures.** No signature, the same signer twice, or a signature made for
  another payout or another wallet output is refused
  (`pay_with_no_signature_refused`, `pay_with_the_same_signer_twice_refused`,
  `signature_for_another_payout_refused`, `a_signature_for_another_wallet_output_fails`).
- **Amounts.** Paying more than was signed, over the two-signature cap, or past
  the period's allowance is refused (`pay_that_takes_more_than_signed_refused`,
  `pay_over_operational_cap_refused`, `allowance_used_up_within_the_period_refused`).
- **Queue and close.** A queue with fewer signatures than the vault needs, a
  shorter delay, a second item while one waits, a close that pays someone else
  or keeps part of the funds, and a close approval reused for an update are all
  refused. A rewrite of the rules is never queued.
- **Deposits.** A deposit that adds a token, adds less than 10 ADA, changes the
  depositor's data, goes to another address, carries a signature, or reuses
  the deposit approval for a spend or a close is refused (the `deposit_*` tests).
- **Signature scheme.** Winternitz test vectors shared with the off-chain code
  reject a flipped signature byte and another message (`wots_vectors.test.ak`),
  and the off-chain encoder matches the chain byte for byte (`offchain_parity.test.ak`).

## What it does not protect against

These are stated in full in the [specification's limits](spec/pq_treasury.md#limits-stated).

- **The Ed25519 floor is needed to act.** Every action but running a queued
  close is a wallet spend, and the wallet requires its Ed25519 floor on every
  spend. Against a quantum attacker the one-time signatures still hold, but if
  the wallet's Ed25519 member key is lost, nothing can be paid or queued. The
  Settings instance that holds the floor is sealed at creation, so the floor
  can be neither changed nor closed, by an attacker or by its owners.
- **Interrupted signing.** A deposit of 10 ADA or more moves the wallet output,
  and a signature prepared for the old output no longer fits, except a
  cancel's, which names the queued item. Each interruption costs its sender
  10 ADA, which stays in the treasury, and no deposit lands while an item
  waits.
- **Two devices, one backup.** The off-chain signer records each key it uses
  in the browser. Two devices restored from the same backup, or a browser
  whose storage was cleared after a signature that never landed, can sign
  again with the same key. Only one such transaction can land (attack 8), but
  a key that signed two messages is weaker. Sign from one device at a time.
- **Stolen signer secrets.** A thief holding the secrets of `m_vault`
  signers and the member key cannot take funds past the payment limits, but
  can freeze the treasury, for example by cancelling its own queued item with
  those signers' reserved keys, which leaves them with no key at all, or by
  using up a stolen signer's ordinary keys with one payment signed with key
  999.
- **Key supply.** Each signer has 1024 one-time keys, 1000 for any action and
  the last 24 for cancelling only. No rewrite of the rules
  can run (see round two above), so signers cannot be rotated in place. When
  keys run low, close the treasury through the vault, which needs `m_vault`
  signers with keys left, and create a new one.
- **The emergency switch.** Raising it turns direct payments off for good.
  Large payouts and a close still run through the vault.
- **Size.** A signature with its proof is about 2.6 KB, so a transaction holds
  five at most. A treasury has at most five signers.
- **Per period, not a sliding window.** Up to twice a period's limit can leave
  within minutes, across the end of one period and the start of the next.
- **Reference outputs.** They sit at this script's address and are locked
  for good, about 60 tADA per treasury.
- **The reward account.** Anyone can pay into it. The client reads its
  balance and withdraws all of it in every action (round nine), so it relies
  on the chain provider to report that balance. On today's ledger the balance
  changes only at an epoch boundary, and an action refused because it moved
  is sent again with the same signatures, using up no key (round ten), up to
  five attempts 30 seconds apart by default. Past that the keys stay spent (round
  eleven).
- **Direct deposits (CIP-159).** The next ledger era is planned to let anyone
  pay into a reward account in any block. A thief could then keep this
  script's balance moving, and no cancel built from an earlier read would
  land. The approval must change before a network adopts that era. Preprod
  and preview were on protocol 11, without it, on 13 December 2026.
- **Script addresses as recipients.** A payout output carries the payout tag
  as its datum, so the contract refuses any recipient that is not a key
  address.
- **Unaudited.** The scripts have been reviewed by the team and by the second review above, not audited.

## Reporting a problem

This is testnet code with no real funds. Open an issue on this repository, or
if you would rather not post it publicly, say so in an issue and we will
arrange another channel.
