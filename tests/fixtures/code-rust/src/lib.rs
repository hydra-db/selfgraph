mod buf;
mod nested;
pub mod parse;
mod units;

pub use crate::buf::{Buf, Chain};

pub fn helper() -> u8 {
    0
}

mod scalar {
    pub fn add(x: u8) -> u8 {
        x
    }
}

mod small {
    use super::*;

    pub fn add(x: u8) -> u8 {
        helper() + x
    }

    pub fn twice(x: u8) -> u8 {
        add(add(x))
    }
}
