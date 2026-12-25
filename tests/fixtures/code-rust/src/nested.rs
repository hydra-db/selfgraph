use crate::{
    parse::{self as text},
    units::{deep::{three, *}, one, two as second},
};
use {crate::units::five};

pub fn run() {
    one();
    second();
    three();
    four();
    five();
    text::Parser::new();
}
