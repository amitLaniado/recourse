#![no_std]
//! Recourse: refunds for paid API calls that nobody has to arbitrate.
//!
//! A provider posts a bond and publishes terms. Each payment reserves part of
//! that bond before any money moves. If the provider's own signature proves a
//! breach, or it stays silent, the contract pays the buyer from the bond.

mod events;
mod types;

#[cfg(test)]
mod test;

use soroban_sdk::{
    contract, contractimpl, token::TokenClient, xdr::ToXdr, Address, Bytes, BytesN, Env,
};

use events::{Answered, CallPaid, Compensated, OfferCreated, Released, SilenceReported};
use types::Key;
pub use types::{Breach, Call, CallState, Error, Offer, Receipt, Terms};

/// Largest response body a provider may post on-chain, in bytes.
pub const MAX_BODY: u32 = 4096;
/// Longest time any single window may last. Keeps every live call well inside
/// the storage lifetime set below.
pub const MAX_WINDOW: u64 = 14 * 24 * 60 * 60;

const DAY_LEDGERS: u32 = 17_280;
const TTL_THRESHOLD: u32 = 45 * DAY_LEDGERS;
const TTL_EXTEND: u32 = 60 * DAY_LEDGERS;

#[contract]
pub struct Recourse;

#[contractimpl]
impl Recourse {
    /// `token` is the only asset used for prices, bonds and payouts.
    pub fn __constructor(env: Env, token: Address) {
        env.storage().instance().set(&Key::Token, &token);
        env.storage().instance().set(&Key::NextOffer, &0u64);
        env.storage().instance().set(&Key::NextCall, &0u64);
    }

    // ---- Provider ----

    pub fn create_offer(
        env: Env,
        provider: Address,
        signer: BytesN<32>,
        terms: Terms,
        bond: i128,
    ) -> Result<u64, Error> {
        provider.require_auth();
        check_terms(&terms)?;
        if bond < 0 {
            return Err(Error::InvalidAmount);
        }
        let offer_id = next_id(&env, &Key::NextOffer);
        let offer = Offer {
            provider: provider.clone(),
            signer,
            terms,
            free_bond: bond,
            reserved: 0,
            paused: false,
        };
        save_offer(&env, offer_id, &offer);
        if bond > 0 {
            token(&env).transfer(&provider, env.current_contract_address(), &bond);
        }
        OfferCreated { offer_id, provider }.publish(&env);
        Ok(offer_id)
    }

    pub fn add_bond(env: Env, offer_id: u64, amount: i128) -> Result<(), Error> {
        let mut offer = load_offer(&env, offer_id)?;
        offer.provider.require_auth();
        if amount <= 0 {
            return Err(Error::InvalidAmount);
        }
        offer.free_bond += amount;
        save_offer(&env, offer_id, &offer);
        token(&env).transfer(&offer.provider, env.current_contract_address(), &amount);
        Ok(())
    }

    /// Withdraws bond that backs no open call. Reserved bond cannot leave.
    pub fn withdraw_bond(env: Env, offer_id: u64, amount: i128) -> Result<(), Error> {
        let mut offer = load_offer(&env, offer_id)?;
        offer.provider.require_auth();
        if amount <= 0 {
            return Err(Error::InvalidAmount);
        }
        if amount > offer.free_bond {
            return Err(Error::InsufficientCover);
        }
        offer.free_bond -= amount;
        save_offer(&env, offer_id, &offer);
        token(&env).transfer(&env.current_contract_address(), &offer.provider, &amount);
        Ok(())
    }

    /// Changes what future calls are sold under. Paid calls keep their terms.
    pub fn update_offer(
        env: Env,
        offer_id: u64,
        signer: BytesN<32>,
        terms: Terms,
        paused: bool,
    ) -> Result<(), Error> {
        let mut offer = load_offer(&env, offer_id)?;
        offer.provider.require_auth();
        check_terms(&terms)?;
        offer.signer = signer;
        offer.terms = terms;
        offer.paused = paused;
        save_offer(&env, offer_id, &offer);
        Ok(())
    }

    /// Answers a silence report by delivering the response on-chain. The body
    /// goes out in an event, so answering and delivering are the same act.
    pub fn answer(
        env: Env,
        call_id: u64,
        body: Bytes,
        receipt: Receipt,
        signature: BytesN<64>,
    ) -> Result<(), Error> {
        let mut call = load_call(&env, call_id)?;
        if call.state != CallState::Silent {
            return Err(Error::WrongState);
        }
        if env.ledger().timestamp() > call.silent_at + call.terms.answer_within {
            return Err(Error::TooLate);
        }
        if body.len() > MAX_BODY {
            return Err(Error::BodyTooLarge);
        }
        verify(&env, &call, call_id, &receipt, &signature)?;
        if find_breach(&call, &receipt).is_some() {
            return Err(Error::ReceiptInBreach);
        }
        if env.crypto().sha256(&body).to_bytes() != receipt.response_hash {
            return Err(Error::BodyMismatch);
        }

        call.state = CallState::Closed;
        save_call(&env, call_id, &call);
        let provider = release_cover(&env, &call)?;
        pay_out(&env, &provider, call.terms.claim_deposit);
        Answered { call_id, body }.publish(&env);
        Ok(())
    }

    // ---- Buyer ----

    /// Pays for one call. Fails before taking money if the bond cannot cover it.
    /// `expected` must equal the current terms, so a provider cannot change them
    /// between the buyer reading and paying.
    pub fn pay(
        env: Env,
        buyer: Address,
        offer_id: u64,
        request_hash: BytesN<32>,
        expected: Terms,
    ) -> Result<u64, Error> {
        buyer.require_auth();
        let mut offer = load_offer(&env, offer_id)?;
        if offer.paused {
            return Err(Error::OfferPaused);
        }
        if offer.terms != expected {
            return Err(Error::InvalidTerms);
        }
        if offer.free_bond < offer.terms.cover {
            return Err(Error::InsufficientCover);
        }
        offer.free_bond -= offer.terms.cover;
        offer.reserved += offer.terms.cover;
        save_offer(&env, offer_id, &offer);

        let call_id = next_id(&env, &Key::NextCall);
        let call = Call {
            offer_id,
            buyer: buyer.clone(),
            signer: offer.signer.clone(),
            request_hash: request_hash.clone(),
            terms: offer.terms.clone(),
            paid_at: env.ledger().timestamp(),
            silent_at: 0,
            state: CallState::Paid,
        };
        save_call(&env, call_id, &call);
        token(&env).transfer(&buyer, &offer.provider, &offer.terms.price);
        CallPaid {
            call_id,
            offer_id,
            buyer,
            request_hash,
        }
        .publish(&env);
        Ok(call_id)
    }

    /// Claims with a receipt that breaks the terms on its face. Anyone may
    /// submit it. The money only ever goes to the buyer.
    pub fn claim_breach(
        env: Env,
        call_id: u64,
        receipt: Receipt,
        signature: BytesN<64>,
    ) -> Result<Breach, Error> {
        let call = load_claimable(&env, call_id)?;
        verify(&env, &call, call_id, &receipt, &signature)?;
        let breach = find_breach(&call, &receipt).ok_or(Error::NoBreach)?;
        compensate(&env, call_id, call, breach)?;
        Ok(breach)
    }

    /// Claims with two valid receipts that give different answers to one call.
    pub fn claim_equivocation(
        env: Env,
        call_id: u64,
        first: Receipt,
        first_signature: BytesN<64>,
        second: Receipt,
        second_signature: BytesN<64>,
    ) -> Result<(), Error> {
        let call = load_claimable(&env, call_id)?;
        verify(&env, &call, call_id, &first, &first_signature)?;
        verify(&env, &call, call_id, &second, &second_signature)?;
        if first == second {
            return Err(Error::NoBreach);
        }
        compensate(&env, call_id, call, Breach::Equivocation)
    }

    /// Reports that no valid signed response arrived. Starts the answer clock.
    pub fn report_silence(env: Env, call_id: u64) -> Result<(), Error> {
        let mut call = load_call(&env, call_id)?;
        call.buyer.require_auth();
        if call.state != CallState::Paid {
            return Err(Error::WrongState);
        }
        let now = env.ledger().timestamp();
        if now < call.paid_at + call.terms.respond_within {
            return Err(Error::TooEarly);
        }
        if now > call.paid_at + call.terms.claim_within {
            return Err(Error::TooLate);
        }
        call.state = CallState::Silent;
        call.silent_at = now;
        save_call(&env, call_id, &call);
        if call.terms.claim_deposit > 0 {
            token(&env).transfer(
                &call.buyer,
                env.current_contract_address(),
                &call.terms.claim_deposit,
            );
        }
        SilenceReported {
            call_id,
            answer_by: now + call.terms.answer_within,
        }
        .publish(&env);
        Ok(())
    }

    // ---- Anyone ----

    /// Pays the buyer once a silence report went unanswered.
    pub fn resolve_silence(env: Env, call_id: u64) -> Result<(), Error> {
        let call = load_call(&env, call_id)?;
        if call.state != CallState::Silent {
            return Err(Error::WrongState);
        }
        if env.ledger().timestamp() <= call.silent_at + call.terms.answer_within {
            return Err(Error::TooEarly);
        }
        compensate(&env, call_id, call, Breach::Silence)
    }

    /// Frees the cover of a call whose claim window passed without a claim.
    pub fn release(env: Env, call_id: u64) -> Result<(), Error> {
        let mut call = load_call(&env, call_id)?;
        if call.state != CallState::Paid {
            return Err(Error::WrongState);
        }
        if env.ledger().timestamp() <= call.paid_at + call.terms.claim_within {
            return Err(Error::TooEarly);
        }
        call.state = CallState::Closed;
        save_call(&env, call_id, &call);
        release_cover(&env, &call)?;
        Released { call_id }.publish(&env);
        Ok(())
    }

    pub fn offer(env: Env, offer_id: u64) -> Result<Offer, Error> {
        load_offer(&env, offer_id)
    }

    pub fn call(env: Env, call_id: u64) -> Result<Call, Error> {
        load_call(&env, call_id)
    }

    pub fn token(env: Env) -> Address {
        env.storage().instance().get(&Key::Token).unwrap()
    }
}

fn check_terms(t: &Terms) -> Result<(), Error> {
    let windows_ok = [t.respond_within, t.answer_within, t.claim_within]
        .iter()
        .all(|w| *w > 0 && *w <= MAX_WINDOW);
    if t.price <= 0
        || t.cover < t.price
        || t.claim_deposit < 0
        || t.min_value > t.max_value
        || !windows_ok
        || t.claim_within <= t.respond_within
    {
        return Err(Error::InvalidTerms);
    }
    Ok(())
}

/// Checks that the receipt is about this call and carries the provider's
/// signature. An invalid signature aborts the whole transaction.
fn verify(
    env: &Env,
    call: &Call,
    call_id: u64,
    receipt: &Receipt,
    signature: &BytesN<64>,
) -> Result<(), Error> {
    if receipt.contract != env.current_contract_address() || receipt.call_id != call_id {
        return Err(Error::ReceiptMismatch);
    }
    let message = receipt.clone().to_xdr(env);
    env.crypto()
        .ed25519_verify(&call.signer, &message, signature);
    Ok(())
}

fn find_breach(call: &Call, receipt: &Receipt) -> Option<Breach> {
    if receipt.request_hash != call.request_hash {
        Some(Breach::WrongRequest)
    } else if receipt.observed_at.saturating_add(call.terms.max_age) < call.paid_at {
        Some(Breach::Stale)
    } else if receipt.value < call.terms.min_value || receipt.value > call.terms.max_value {
        Some(Breach::OutOfBounds)
    } else {
        None
    }
}

/// A receipt can still prove a breach while a silence report is open.
fn load_claimable(env: &Env, call_id: u64) -> Result<Call, Error> {
    let call = load_call(env, call_id)?;
    match call.state {
        CallState::Silent => Ok(call),
        CallState::Paid => {
            if env.ledger().timestamp() > call.paid_at + call.terms.claim_within {
                return Err(Error::TooLate);
            }
            Ok(call)
        }
        _ => Err(Error::WrongState),
    }
}

fn compensate(env: &Env, call_id: u64, mut call: Call, breach: Breach) -> Result<(), Error> {
    let deposit = if call.state == CallState::Silent {
        call.terms.claim_deposit
    } else {
        0
    };
    call.state = CallState::Compensated;
    save_call(env, call_id, &call);

    let mut offer = load_offer(env, call.offer_id)?;
    offer.reserved -= call.terms.cover;
    save_offer(env, call.offer_id, &offer);

    pay_out(env, &call.buyer, call.terms.cover + deposit);
    Compensated {
        call_id,
        breach,
        amount: call.terms.cover,
    }
    .publish(env);
    Ok(())
}

fn release_cover(env: &Env, call: &Call) -> Result<Address, Error> {
    let mut offer = load_offer(env, call.offer_id)?;
    offer.reserved -= call.terms.cover;
    offer.free_bond += call.terms.cover;
    save_offer(env, call.offer_id, &offer);
    Ok(offer.provider)
}

fn pay_out(env: &Env, to: &Address, amount: i128) {
    if amount > 0 {
        token(env).transfer(&env.current_contract_address(), to, &amount);
    }
}

fn token(env: &Env) -> TokenClient<'_> {
    let address: Address = env.storage().instance().get(&Key::Token).unwrap();
    TokenClient::new(env, &address)
}

fn next_id(env: &Env, key: &Key) -> u64 {
    let storage = env.storage().instance();
    let id: u64 = storage.get(key).unwrap();
    storage.set(key, &(id + 1));
    storage.extend_ttl(TTL_THRESHOLD, TTL_EXTEND);
    id
}

fn load_offer(env: &Env, id: u64) -> Result<Offer, Error> {
    env.storage()
        .persistent()
        .get(&Key::Offer(id))
        .ok_or(Error::OfferNotFound)
}

fn save_offer(env: &Env, id: u64, offer: &Offer) {
    save(env, &Key::Offer(id), offer);
}

fn load_call(env: &Env, id: u64) -> Result<Call, Error> {
    env.storage()
        .persistent()
        .get(&Key::Call(id))
        .ok_or(Error::CallNotFound)
}

fn save_call(env: &Env, id: u64, call: &Call) {
    save(env, &Key::Call(id), call);
}

fn save<V: soroban_sdk::IntoVal<Env, soroban_sdk::Val>>(env: &Env, key: &Key, value: &V) {
    let storage = env.storage().persistent();
    storage.set(key, value);
    storage.extend_ttl(key, TTL_THRESHOLD, TTL_EXTEND);
}
