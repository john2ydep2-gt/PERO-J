use soroban_sdk::{contracttype, Address};

// Council governance, bet limit, and market lifecycle events
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct CouncilVoteCastEvent {
    pub proposal_id: u64,
    pub voter: Address,
    pub support: bool,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct CouncilThresholdReachedEvent {
    pub proposal_id: u64,
    pub outcome: u32,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct BetLimitExceededEvent {
    pub user: Address,
    pub attempted_amount: i128,
    pub max_limit: i128,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct OutcomeFinalizedEvent {
    pub outcome_yes: bool,
    pub ledger: u32,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PayoutClaimedEvent {
    pub bettor: Address,
    pub amount: i128,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct RefundClaimedEvent {
    pub bettor: Address,
    pub amount: i128,
}
