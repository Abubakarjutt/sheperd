use std::collections::HashMap;
use crate::util::{self, helper as h};

/// Adds numbers.
/// Second line.
pub fn add(a: i32, b: i32) -> i32 {
    helper(a) + b
}

/// A point.
#[derive(Debug)]
pub struct Point {
    x: i32,
}

pub enum Kind {
    A,
}

pub trait Shape {
    fn area(&self) -> f64;
}

impl Shape for Point {
    /// Area.
    fn area(&self) -> f64 {
        compute(self.x)
    }
}

impl Point {
    pub fn new() -> Self {
        let m = HashMap::new();
        println!("{:?}", m);
        Point { x: 0 }
    }
}

pub const MAX: i32 = 3;

pub type Alias = i32;

mod inner {
    fn hidden() {}
}
