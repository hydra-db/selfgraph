pub trait Buf {
    fn remaining(&self) -> usize;
}

pub struct Chain<T> {
    a: T,
}

impl<T: Buf> Chain<T> {
    pub fn left(&self) -> usize {
        self.a.remaining()
    }
}

pub trait Mark {
    fn remaining(&self) -> usize;
}

impl<U: Buf> Chain<U> {
    pub fn right<T: Mark>(&self, _t: T) -> usize {
        self.a.remaining()
    }
}

pub fn total<B>(b: &B) -> usize
where
    B: Buf,
{
    b.remaining() + crate::helper() as usize
}

pub struct Number;

impl core::str::FromStr for Number {
    type Err = String;

    fn from_str(s: &str) -> Result<Number, String> {
        Err(s.to_string())
    }
}
