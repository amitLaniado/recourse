extern crate std;

use ed25519_dalek::{Signer, SigningKey};
use soroban_sdk::{
    testutils::{Address as _, Ledger},
    token::{StellarAssetClient, TokenClient},
    xdr::ToXdr,
    Address, Bytes, BytesN, Env,
};

use crate::{Breach, CallState, Error, Receipt, Recourse, RecourseClient, Terms};

const START: u64 = 1_800_000_000;
const BOND: i128 = 1_000;
const BUYER_FUNDS: i128 = 500;

struct Setup {
    env: Env,
    client: RecourseClient<'static>,
    token: TokenClient<'static>,
    provider: Address,
    buyer: Address,
    key: SigningKey,
    offer_id: u64,
}

fn terms() -> Terms {
    Terms {
        price: 10,
        cover: 100,
        max_age: 60,
        min_value: 1,
        max_value: 1_000_000,
        respond_within: 30,
        answer_within: 300,
        claim_within: 3_600,
        claim_deposit: 5,
    }
}

fn setup() -> Setup {
    let env = Env::default();
    env.mock_all_auths();
    env.ledger().set_timestamp(START);
    let issuer = env.register_stellar_asset_contract_v2(Address::generate(&env));
    let token = TokenClient::new(&env, &issuer.address());
    let mint = StellarAssetClient::new(&env, &issuer.address());
    let provider = Address::generate(&env);
    let buyer = Address::generate(&env);
    mint.mint(&provider, &BOND);
    mint.mint(&buyer, &BUYER_FUNDS);
    let id = env.register(Recourse, (issuer.address(),));
    let client = RecourseClient::new(&env, &id);
    let key = SigningKey::from_bytes(&[7; 32]);
    let offer_id = client.create_offer(&provider, &public(&env, &key), &terms(), &BOND);
    Setup {
        env,
        client,
        token,
        provider,
        buyer,
        key,
        offer_id,
    }
}

fn public(env: &Env, key: &SigningKey) -> BytesN<32> {
    BytesN::from_array(env, &key.verifying_key().to_bytes())
}

impl Setup {
    fn request(&self) -> BytesN<32> {
        BytesN::from_array(&self.env, &[1; 32])
    }

    fn pay(&self) -> u64 {
        self.client
            .pay(&self.buyer, &self.offer_id, &self.request(), &terms())
    }

    fn body(&self) -> Bytes {
        Bytes::from_slice(&self.env, b"{\"price\":42}")
    }

    /// A receipt that honours the terms.
    fn receipt(&self, call_id: u64) -> Receipt {
        Receipt {
            contract: self.client.address.clone(),
            call_id,
            request_hash: self.request(),
            response_hash: self.env.crypto().sha256(&self.body()).to_bytes(),
            observed_at: START,
            value: 42,
        }
    }

    fn sign(&self, receipt: &Receipt) -> BytesN<64> {
        self.sign_with(&self.key, receipt)
    }

    fn sign_with(&self, key: &SigningKey, receipt: &Receipt) -> BytesN<64> {
        let message: std::vec::Vec<u8> = receipt.clone().to_xdr(&self.env).iter().collect();
        BytesN::from_array(&self.env, &key.sign(&message).to_bytes())
    }

    fn wait(&self, seconds: u64) {
        let now = self.env.ledger().timestamp();
        self.env.ledger().set_timestamp(now + seconds);
    }

    fn buyer_balance(&self) -> i128 {
        self.token.balance(&self.buyer)
    }

    /// The contract must always hold exactly the bond it reports, plus deposits.
    fn assert_solvent(&self, deposits: i128) {
        let offer = self.client.offer(&self.offer_id);
        assert_eq!(
            self.token.balance(&self.client.address),
            offer.free_bond + offer.reserved + deposits
        );
    }
}

#[test]
fn paying_reserves_cover_and_pays_the_provider() {
    let s = setup();
    s.pay();
    let offer = s.client.offer(&s.offer_id);
    assert_eq!((offer.free_bond, offer.reserved), (900, 100));
    assert_eq!(s.token.balance(&s.provider), 10);
    assert_eq!(s.buyer_balance(), 490);
    s.assert_solvent(0);
}

#[test]
fn a_call_the_bond_cannot_cover_takes_no_money() {
    let s = setup();
    for _ in 0..10 {
        s.pay();
    }
    let result = s
        .client
        .try_pay(&s.buyer, &s.offer_id, &s.request(), &terms());
    assert_eq!(result, Err(Ok(Error::InsufficientCover)));
    assert_eq!(s.buyer_balance(), BUYER_FUNDS - 100);
}

#[test]
fn terms_changed_before_payment_are_rejected() {
    let s = setup();
    let mut worse = terms();
    worse.max_age = 86_400;
    s.client
        .update_offer(&s.offer_id, &public(&s.env, &s.key), &worse, &false);
    let result = s
        .client
        .try_pay(&s.buyer, &s.offer_id, &s.request(), &terms());
    assert_eq!(result, Err(Ok(Error::InvalidTerms)));
}

#[test]
fn terms_changed_after_payment_do_not_apply() {
    let s = setup();
    let id = s.pay();
    let mut worse = terms();
    worse.max_age = 86_400;
    let other = SigningKey::from_bytes(&[8; 32]);
    s.client
        .update_offer(&s.offer_id, &public(&s.env, &other), &worse, &false);
    let mut stale = s.receipt(id);
    stale.observed_at = START - 61;
    assert_eq!(
        s.client.claim_breach(&id, &stale, &s.sign(&stale)),
        Breach::Stale
    );
}

#[test]
fn stale_data_pays_the_buyer() {
    let s = setup();
    let id = s.pay();
    let mut r = s.receipt(id);
    r.observed_at = START - 61;
    assert_eq!(s.client.claim_breach(&id, &r, &s.sign(&r)), Breach::Stale);
    assert_eq!(s.buyer_balance(), BUYER_FUNDS - 10 + 100);
    assert_eq!(s.client.call(&id).state, CallState::Compensated);
    s.assert_solvent(0);
}

#[test]
fn data_exactly_at_the_age_limit_is_accepted() {
    let s = setup();
    let id = s.pay();
    let mut r = s.receipt(id);
    r.observed_at = START - 60;
    assert_eq!(
        s.client.try_claim_breach(&id, &r, &s.sign(&r)),
        Err(Ok(Error::NoBreach))
    );
}

#[test]
fn value_bounds_are_inclusive() {
    let s = setup();
    for (value, expected) in [(0, true), (1, false), (1_000_000, false), (1_000_001, true)] {
        let id = s.pay();
        let mut r = s.receipt(id);
        r.value = value;
        let result = s.client.try_claim_breach(&id, &r, &s.sign(&r));
        assert_eq!(
            result == Ok(Ok(Breach::OutOfBounds)),
            expected,
            "value {value}"
        );
    }
}

#[test]
fn an_answer_to_another_question_pays_the_buyer() {
    let s = setup();
    let id = s.pay();
    let mut r = s.receipt(id);
    r.request_hash = BytesN::from_array(&s.env, &[2; 32]);
    assert_eq!(
        s.client.claim_breach(&id, &r, &s.sign(&r)),
        Breach::WrongRequest
    );
}

#[test]
fn a_breach_pays_only_once() {
    let s = setup();
    let id = s.pay();
    let mut r = s.receipt(id);
    r.value = 0;
    let sig = s.sign(&r);
    s.client.claim_breach(&id, &r, &sig);
    assert_eq!(
        s.client.try_claim_breach(&id, &r, &sig),
        Err(Ok(Error::WrongState))
    );
}

#[test]
fn a_forged_receipt_is_rejected() {
    let s = setup();
    let id = s.pay();
    let mut r = s.receipt(id);
    r.value = 0;
    let forged = s.sign_with(&SigningKey::from_bytes(&[9; 32]), &r);
    assert!(s.client.try_claim_breach(&id, &r, &forged).is_err());
    assert_eq!(s.client.call(&id).state, CallState::Paid);
}

#[test]
fn a_receipt_cannot_be_replayed_on_another_call() {
    let s = setup();
    let first = s.pay();
    let second = s.pay();
    let mut r = s.receipt(first);
    r.value = 0;
    let result = s.client.try_claim_breach(&second, &r, &s.sign(&r));
    assert_eq!(result, Err(Ok(Error::ReceiptMismatch)));
}

#[test]
fn two_different_signed_answers_pay_the_buyer() {
    let s = setup();
    let id = s.pay();
    let a = s.receipt(id);
    let mut b = s.receipt(id);
    b.value = 43;
    let same = s
        .client
        .try_claim_equivocation(&id, &a, &s.sign(&a), &a, &s.sign(&a));
    assert_eq!(same, Err(Ok(Error::NoBreach)));
    s.client
        .claim_equivocation(&id, &a, &s.sign(&a), &b, &s.sign(&b));
    assert_eq!(s.buyer_balance(), BUYER_FUNDS - 10 + 100);
}

#[test]
fn unanswered_silence_pays_cover_and_returns_the_deposit() {
    let s = setup();
    let id = s.pay();
    assert_eq!(s.client.try_report_silence(&id), Err(Ok(Error::TooEarly)));
    s.wait(30);
    s.client.report_silence(&id);
    s.assert_solvent(5);
    s.wait(300);
    assert_eq!(s.client.try_resolve_silence(&id), Err(Ok(Error::TooEarly)));
    s.wait(1);
    s.client.resolve_silence(&id);
    assert_eq!(s.buyer_balance(), BUYER_FUNDS - 10 + 100);
    s.assert_solvent(0);
}

#[test]
fn a_false_silence_report_costs_the_buyer_the_deposit() {
    let s = setup();
    let id = s.pay();
    s.wait(30);
    s.client.report_silence(&id);
    let r = s.receipt(id);
    s.client.answer(&id, &s.body(), &r, &s.sign(&r));
    assert_eq!(s.client.call(&id).state, CallState::Closed);
    assert_eq!(s.buyer_balance(), BUYER_FUNDS - 10 - 5);
    assert_eq!(s.token.balance(&s.provider), 10 + 5);
    assert_eq!(s.client.offer(&s.offer_id).free_bond, BOND);
    s.assert_solvent(0);
}

#[test]
fn an_answer_must_deliver_the_signed_body_and_honour_the_terms() {
    let s = setup();
    let id = s.pay();
    s.wait(30);
    s.client.report_silence(&id);
    let good = s.receipt(id);
    let wrong_body = Bytes::from_slice(&s.env, b"{}");
    assert_eq!(
        s.client.try_answer(&id, &wrong_body, &good, &s.sign(&good)),
        Err(Ok(Error::BodyMismatch))
    );
    let mut bad = s.receipt(id);
    bad.value = 0;
    assert_eq!(
        s.client.try_answer(&id, &s.body(), &bad, &s.sign(&bad)),
        Err(Ok(Error::ReceiptInBreach))
    );
    s.wait(301);
    assert_eq!(
        s.client.try_answer(&id, &s.body(), &good, &s.sign(&good)),
        Err(Ok(Error::TooLate))
    );
}

#[test]
fn a_proven_breach_ends_an_open_silence_report() {
    let s = setup();
    let id = s.pay();
    s.wait(30);
    s.client.report_silence(&id);
    let mut r = s.receipt(id);
    r.value = 0;
    s.client.claim_breach(&id, &r, &s.sign(&r));
    assert_eq!(s.buyer_balance(), BUYER_FUNDS - 10 + 100);
    s.assert_solvent(0);
}

#[test]
fn reserved_bond_cannot_be_withdrawn_until_released() {
    let s = setup();
    let id = s.pay();
    assert_eq!(
        s.client.try_withdraw_bond(&s.offer_id, &901),
        Err(Ok(Error::InsufficientCover))
    );
    s.client.withdraw_bond(&s.offer_id, &900);
    assert_eq!(s.client.try_release(&id), Err(Ok(Error::TooEarly)));
    s.wait(3_601);
    assert_eq!(s.client.try_report_silence(&id), Err(Ok(Error::TooLate)));
    s.client.release(&id);
    s.client.withdraw_bond(&s.offer_id, &100);
    assert_eq!(s.token.balance(&s.provider), BOND + 10);
    s.assert_solvent(0);
}

#[test]
fn unsafe_terms_are_rejected() {
    let s = setup();
    let edits: [fn(&mut Terms); 6] = [
        |t| t.price = 0,
        |t| t.cover = 9,
        |t| t.min_value = t.max_value + 1,
        |t| t.claim_within = t.respond_within,
        |t| t.answer_within = u64::MAX,
        |t| t.claim_deposit = -1,
    ];
    for edit in edits {
        let mut t = terms();
        edit(&mut t);
        let result = s
            .client
            .try_create_offer(&s.provider, &public(&s.env, &s.key), &t, &0);
        assert_eq!(result, Err(Ok(Error::InvalidTerms)));
    }
}

#[test]
fn a_paused_offer_sells_nothing() {
    let s = setup();
    s.client
        .update_offer(&s.offer_id, &public(&s.env, &s.key), &terms(), &true);
    let result = s
        .client
        .try_pay(&s.buyer, &s.offer_id, &s.request(), &terms());
    assert_eq!(result, Err(Ok(Error::OfferPaused)));
}

/// `sdk/test/receipt.test.ts` checks the same bytes. If either side changes its
/// encoding, provider signatures stop verifying on-chain.
#[test]
fn receipt_encoding_matches_the_sdk() {
    let env = Env::default();
    let receipt = Receipt {
        contract: Address::from_str(
            &env,
            "CAAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQC526",
        ),
        call_id: 7,
        request_hash: BytesN::from_array(&env, &[2; 32]),
        response_hash: BytesN::from_array(&env, &[3; 32]),
        observed_at: START,
        value: -42,
    };
    let digest = env.crypto().sha256(&receipt.to_xdr(&env)).to_bytes();
    let hex: std::string::String = digest
        .to_array()
        .iter()
        .map(|b| std::format!("{b:02x}"))
        .collect();
    assert_eq!(
        hex,
        "42b92acc91166e992834d24229a864cdf9b5c48adba750bdde899d6c26db7f62"
    );
}
