mod helper;

pub fn message() -> String {
    format!("{} {}", sdk::greeting(), helper::name())
}
