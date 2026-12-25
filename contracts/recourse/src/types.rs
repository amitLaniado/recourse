use soroban_sdk::{contracterror, contracttype, Address, BytesN};

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq)]
#[repr(u32)]
pub enum Error {
    OfferNotFound = 1,
    CallNotFound = 2,
    OfferPaused = 3,
    InvalidTerms = 4,
    InvalidAmount = 5,
    /// The free bond cannot back one more call. No money moves.
    InsufficientCover = 6,
    /// The call is not in the state this action needs.
    WrongState = 7,
    TooEarly = 8,
    TooLate = 9,
    /// The receipt was issued for another contract or another call.
    ReceiptMismatch = 10,
    /// The receipt honours the terms, so there is nothing to claim.
    NoBreach = 11,
    /// The receipt breaks the terms, so it cannot answer a claim.
    ReceiptInBreach = 12,
    BodyMismatch = 13,
    BodyTooLarge = 14,
}

/// What a provider promises for every call. Copied into each call at payment,
/// so later edits never change a promise that was already paid for.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Terms {
    /// Paid to the provider for each call.
    pub price: i128,
    /// Paid to the buyer from the bond on a proven breach. At least `price`.
    pub cover: i128,
    /// Oldest acceptable data, in seconds before payment.
    pub max_age: u64,
    /// Inclusive bounds the signed value must fall in.
    pub min_value: i128,
    pub max_value: i128,
    /// Seconds after payment before a buyer may report silence.
    pub respond_within: u64,
    /// Seconds a provider has to answer a silence report on-chain.
    pub answer_within: u64,
    /// Seconds after payment during which a claim may be opened.
    pub claim_within: u64,
    /// Put up by a buyer reporting silence. Goes to the provider if it answers.
    pub claim_deposit: i128,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Offer {
    pub provider: Address,
    /// Ed25519 key that signs receipts. Kept apart from the account key so an
    /// API server never holds a key that can move the bond.
    pub signer: BytesN<32>,
    pub terms: Terms,
    /// Bond not reserved by any call. The provider may withdraw it.
    pub free_bond: i128,
    /// Bond reserved by calls that can still be claimed.
    pub reserved: i128,
    pub paused: bool,
}

#[contracttype]
#[derive(Copy, Clone, Debug, Eq, PartialEq)]
#[repr(u32)]
pub enum CallState {
    Paid = 0,
    /// The buyer reported silence and the provider's answer clock is running.
    Silent = 1,
    /// Closed in the provider's favour. The cover went back to the bond.
    Closed = 2,
    /// Closed in the buyer's favour. The cover was paid out.
    Compensated = 3,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Call {
    pub offer_id: u64,
    pub buyer: Address,
    pub signer: BytesN<32>,
    pub request_hash: BytesN<32>,
    pub terms: Terms,
    pub paid_at: u64,
    pub silent_at: u64,
    pub state: CallState,
}

/// The provider's signed statement about one response. The signature covers
/// the XDR encoding of this struct. `contract` and `call_id` stop a receipt
/// from being replayed elsewhere.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Receipt {
    pub contract: Address,
    pub call_id: u64,
    pub request_hash: BytesN<32>,
    pub response_hash: BytesN<32>,
    /// When the underlying data was observed, in Unix seconds.
    pub observed_at: u64,
    pub value: i128,
}

#[contracttype]
#[derive(Copy, Clone, Debug, Eq, PartialEq)]
#[repr(u32)]
pub enum Breach {
    WrongRequest = 0,
    Stale = 1,
    OutOfBounds = 2,
    Equivocation = 3,
    Silence = 4,
}

#[contracttype]
#[derive(Clone)]
pub enum Key {
    Token,
    NextOffer,
    NextCall,
    Offer(u64),
    Call(u64),
}
