use tiny_buf::parse::Parser;

#[test]
fn parse() {
    let p = Parser::new();
    let p = p.next();
    p.done();
    tiny_buf::helper();
}
