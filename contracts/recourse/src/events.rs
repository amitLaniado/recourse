use soroban_sdk::{contractevent, Address, Bytes, BytesN};

use crate::types::Breach;

#[contractevent]
pub struct OfferCreated {
    #[topic]
    pub offer_id: u64,
    pub provider: Address,
}

#[contractevent]
pub struct CallPaid {
    #[topic]
    pub call_id: u64,
    #[topic]
    pub offer_id: u64,
    pub buyer: Address,
    pub request_hash: BytesN<32>,
}

#[contractevent]
pub struct SilenceReported {
    #[topic]
    pub call_id: u64,
    pub answer_by: u64,
}

/// Carries the response body, so an answered buyer always receives the data.
#[contractevent]
pub struct Answered {
    #[topic]
    pub call_id: u64,
    pub body: Bytes,
}

#[contractevent]
pub struct Compensated {
    #[topic]
    pub call_id: u64,
    pub breach: Breach,
    pub amount: i128,
}

#[contractevent]
pub struct Released {
    #[topic]
    pub call_id: u64,
}
