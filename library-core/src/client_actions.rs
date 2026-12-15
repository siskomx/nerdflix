//! Actions shared by clients of the standalone and embedded servers.
pub fn valid_pair_code(code: &str) -> bool {
    code.len() == 6 && code.bytes().all(|byte| byte.is_ascii_digit())
}

/// Active jobs must be cancelled before their history entry can be removed.
pub fn recording_action(status: &str) -> &'static str {
    match status {
        "scheduled" | "recording" => "cancel",
        _ => "remove",
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pair_codes_keep_leading_zeroes() {
        assert!(valid_pair_code("001234"));
        for invalid in ["", "12345", "1234567", "12a456", "12 456"] {
            assert!(!valid_pair_code(invalid));
        }
    }

    #[test]
    fn only_active_recordings_can_be_cancelled() {
        for status in ["scheduled", "recording"] {
            assert_eq!(recording_action(status), "cancel");
        }
        for status in ["failed", "cancelled", "done"] {
            assert_eq!(recording_action(status), "remove");
        }
    }
}
