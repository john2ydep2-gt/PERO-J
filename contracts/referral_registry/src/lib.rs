#![no_std]
mod cooldown;
use soroban_sdk::{
    contract, contracterror, contractimpl, contracttype, panic_with_error, symbol_short, vec,
    Address, BytesN, Env, IntoVal, Symbol,
};

const WELCOME_POINTS: u32 = 5;
const WELCOME_TOKENS: i128 = 10_000_000; // 1 IPREDICT (7 decimals)
const DAY_IN_LEDGERS: u32 = 17_280;
const TTL_THRESHOLD: u32 = 30 * DAY_IN_LEDGERS;
const TTL_EXTEND_TO: u32 = 90 * DAY_IN_LEDGERS;

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum Error {
    AlreadyInitialised = 1,
    NotInitialised = 2,
    Unauthorized = 3,
    AlreadyRegistered = 4,
    NotRegistered = 5,
    InsufficientBalance = 6,
    CooldownActive = 7,
    NoBetPlaced = 8,
    AlreadyClaimed = 9,
    SelfReferral = 10,
}

#[contracttype]
#[derive(Clone)]
pub struct Registration {
    pub referrer: Option<Address>,
    pub registered_at: u64,
    pub has_bet: bool,
    pub claimed: bool,
}

#[contracttype]
pub enum DataKey {
    Admin,
    Token,
    Market,
    BalanceToken,
    MinBalance,
    Cooldown,
    LastRegLedger(Address),
    Registration(Address),
    Points(Address),
}

#[contract]
pub struct ReferralRegistry;

fn get<T: soroban_sdk::TryFromVal<Env, soroban_sdk::Val>>(env: &Env, k: &DataKey) -> T {
    env.storage()
        .instance()
        .get(k)
        .unwrap_or_else(|| panic_with_error!(env, Error::NotInitialised))
}

#[contractimpl]
impl ReferralRegistry {
    /// `balance_token` is the XLM (native) token contract used for the
    /// minimum-balance check; `token` is IPREDICT; `market` reports first bets.
    pub fn init(
        env: Env,
        admin: Address,
        token: Address,
        market: Address,
        balance_token: Address,
        min_balance: i128,
        cooldown_secs: u64,
    ) {
        if env.storage().instance().has(&DataKey::Admin) {
            panic_with_error!(&env, Error::AlreadyInitialised);
        }
        let s = env.storage().instance();
        s.set(&DataKey::Admin, &admin);
        s.set(&DataKey::Token, &token);
        s.set(&DataKey::Market, &market);
        s.set(&DataKey::BalanceToken, &balance_token);
        s.set(&DataKey::MinBalance, &min_balance);
        s.set(&DataKey::Cooldown, &cooldown_secs);
    }

    /// Upgrade the contract WASM to `new_wasm_hash` (admin only).
    pub fn upgrade(env: Env, admin: Address, new_wasm_hash: BytesN<32>) {
        admin.require_auth();
        let stored: Address = get(&env, &DataKey::Admin);
        if admin != stored {
            panic_with_error!(&env, Error::Unauthorized);
        }
        env.events().publish(
            (symbol_short!("upgrade"),),
            (new_wasm_hash.clone(), admin),
        );
        env.deployer().update_current_contract_wasm(new_wasm_hash);
    }

    /// Registration requires a non-zero (>= min) XLM balance. No reward is paid here.
    pub fn register(env: Env, user: Address, referrer: Option<Address>) {
        user.require_auth();
        if referrer.as_ref() == Some(&user) {
            panic_with_error!(&env, Error::SelfReferral);
        }
        let key = DataKey::Registration(user.clone());
        if env.storage().persistent().has(&key) {
            panic_with_error!(&env, Error::AlreadyRegistered);
        }
        let bal_token: Address = get(&env, &DataKey::BalanceToken);
        let min: i128 = get(&env, &DataKey::MinBalance);
        let bal: i128 = env.invoke_contract(
            &bal_token,
            &Symbol::new(&env, "balance"),
            vec![&env, user.to_val()],
        );
        if bal <= 0 || bal < min {
            panic_with_error!(&env, Error::InsufficientBalance);
        }
        let current_ledger = env.ledger().sequence();
        let last_key = DataKey::LastRegLedger(user.clone());
        if let Some(last_ledger) = env.storage().persistent().get::<_, u32>(&last_key) {
            if !cooldown::check_registration_cooldown(last_ledger, current_ledger) {
                panic_with_error!(&env, Error::CooldownActive);
            }
        }
        env.storage().persistent().set(&last_key, &current_ledger);
        env.storage().persistent().set(
            &key,
            &Registration {
                referrer,
                registered_at: env.ledger().timestamp(),
                has_bet: false,
                claimed: false,
            },
        );
        env.storage()
            .persistent()
            .extend_ttl(&key, TTL_THRESHOLD, TTL_EXTEND_TO);
        env.storage()
            .instance()
            .extend_ttl(TTL_THRESHOLD, TTL_EXTEND_TO);
    }

    /// Called by the market contract when `user` places their first bet.
    pub fn record_first_bet(env: Env, caller: Address, user: Address) {
        caller.require_auth();
        if caller != get::<Address>(&env, &DataKey::Market) {
            panic_with_error!(&env, Error::Unauthorized);
        }
        let key = DataKey::Registration(user);
        if let Some(mut r) = env.storage().persistent().get::<_, Registration>(&key) {
            r.has_bet = true;
            env.storage().persistent().set(&key, &r);
        }
    }

    /// Pays the welcome bonus once the user has bet and the cooldown has elapsed.
    pub fn claim_welcome_bonus(env: Env, user: Address) {
        user.require_auth();
        let key = DataKey::Registration(user.clone());
        let mut r: Registration = env
            .storage()
            .persistent()
            .get(&key)
            .unwrap_or_else(|| panic_with_error!(&env, Error::NotRegistered));
        if r.claimed {
            panic_with_error!(&env, Error::AlreadyClaimed);
        }
        if !r.has_bet {
            panic_with_error!(&env, Error::NoBetPlaced);
        }
        let cooldown: u64 = get(&env, &DataKey::Cooldown);
        let unlock_at = r.registered_at.saturating_add(cooldown);
        if env.ledger().timestamp() < unlock_at {
            panic_with_error!(&env, Error::CooldownActive);
        }
        r.claimed = true;
        env.storage().persistent().set(&key, &r);

        let pk = DataKey::Points(user.clone());
        let pts: u32 = env.storage().persistent().get(&pk).unwrap_or(0);
        let next_pts = pts.saturating_add(WELCOME_POINTS);
        env.storage().persistent().set(&pk, &next_pts);

        let token: Address = get(&env, &DataKey::Token);
        env.invoke_contract::<()>(
            &token,
            &Symbol::new(&env, "mint"),
            vec![
                &env,
                env.current_contract_address().to_val(),
                user.to_val(),
                WELCOME_TOKENS.into_val(&env),
            ],
        );

        if let Some(referrer) = r.referrer {
            let r_pk = DataKey::Points(referrer.clone());
            let r_pts: u32 = env.storage().persistent().get(&r_pk).unwrap_or(0);
            env.storage().persistent().set(&r_pk, &(r_pts + WELCOME_POINTS));
            env.invoke_contract::<()>(
                &token,
                &Symbol::new(&env, "mint"),
                vec![
                    &env,
                    env.current_contract_address().to_val(),
                    referrer.to_val(),
                    WELCOME_TOKENS.into_val(&env),
                ],
            );
        }
    }

    pub fn get_registration(env: Env, user: Address) -> Option<Registration> {
        env.storage().persistent().get(&DataKey::Registration(user))
    }

    pub fn get_points(env: Env, user: Address) -> u32 {
        env.storage().persistent().get(&DataKey::Points(user)).unwrap_or(0)
    }

    /// Returns the configured cooldown duration in seconds so the frontend can
    /// render the remaining countdown when `CooldownActive` is returned.
    pub fn get_cooldown(env: Env) -> u64 {
        get(&env, &DataKey::Cooldown)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use soroban_sdk::{
        testutils::{Address as _, Events as _},
        IntoVal, TryFromVal,
    };

    fn setup() -> (Env, ReferralRegistryClient<'static>, Address) {
        let env = Env::default();
        env.mock_all_auths();
        let id = env.register_contract(None, ReferralRegistry);
        let client = ReferralRegistryClient::new(&env, &id);
        let admin = Address::generate(&env);
        client.init(
            &admin,
            &Address::generate(&env),
            &Address::generate(&env),
            &Address::generate(&env),
            &0i128,
            &0u64,
        );
        (env, client, admin)
    }

    #[test]
    fn test_upgrade_requires_admin() {
        let (env, client, _admin) = setup();
        let attacker = Address::generate(&env);
        let hash = BytesN::from_array(&env, &[81u8; 32]);
        assert_eq!(
            client.try_upgrade(&attacker, &hash),
            Err(Ok(soroban_sdk::Error::from_contract_error(
                Error::Unauthorized as u32
            )))
        );
    }

    #[test]
    fn test_upgrade_emits_event() {
        let (env, client, admin) = setup();
        let mock_wasm = [0u8; 0];
        let hash = env.deployer().upload_contract_wasm(mock_wasm.as_slice());
        client.upgrade(&admin, &hash);

        let (_, topics, data) = env.events().all().last().unwrap();
        assert_eq!(topics, (symbol_short!("upgrade"),).into_val(&env));
        let (emitted_hash, emitted_admin): (BytesN<32>, Address) =
            TryFromVal::try_from_val(&env, &data).unwrap();
        assert_eq!(emitted_hash, hash);
        assert_eq!(emitted_admin, admin);
    }
}
