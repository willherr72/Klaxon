//! JSON as the Python exporter writes and reads it.
//!
//! The importer checks SHA-256 hashes of the artifacts, so the writer must produce the bytes of
//! `json.dumps(value, sort_keys=True, separators=(",", ":"), ensure_ascii=False, allow_nan=False)`.
//! The reader accepts exactly what `json.loads` accepts with duplicate keys and constants rejected.

use std::collections::BTreeMap;

pub(crate) type Object = BTreeMap<String, Json>;

#[derive(Clone, Debug, PartialEq)]
pub(crate) enum Json {
    Null,
    Bool(bool),
    Int(i64),
    /// Always finite: the callers replace or reject other values first, as the exporter does.
    Float(f64),
    Str(String),
    Array(Vec<Json>),
    /// Keys sort by code point, which is also the UTF-8 byte order `BTreeMap<String, _>` uses.
    Object(Object),
}

impl Json {
    pub(crate) fn str(value: &str) -> Json {
        Json::Str(value.to_owned())
    }

    pub(crate) fn strings<'a>(values: impl IntoIterator<Item = &'a str>) -> Json {
        Json::Array(values.into_iter().map(Json::str).collect())
    }

    pub(crate) fn canonical(&self) -> Vec<u8> {
        let mut out = Vec::new();
        self.write(&mut out);
        out
    }

    fn write(&self, out: &mut Vec<u8>) {
        match self {
            Json::Null => out.extend_from_slice(b"null"),
            Json::Bool(true) => out.extend_from_slice(b"true"),
            Json::Bool(false) => out.extend_from_slice(b"false"),
            Json::Int(value) => out.extend_from_slice(value.to_string().as_bytes()),
            Json::Float(value) => out.extend_from_slice(float_repr(*value).as_bytes()),
            Json::Str(value) => write_string(value, out),
            Json::Array(items) => {
                out.push(b'[');
                for (index, item) in items.iter().enumerate() {
                    if index > 0 {
                        out.push(b',');
                    }
                    item.write(out);
                }
                out.push(b']');
            }
            Json::Object(fields) => {
                out.push(b'{');
                for (index, (key, value)) in fields.iter().enumerate() {
                    if index > 0 {
                        out.push(b',');
                    }
                    write_string(key, out);
                    out.push(b':');
                    value.write(out);
                }
                out.push(b'}');
            }
        }
    }
}

/// Build an object from literal fields.
pub(crate) fn object<const N: usize>(fields: [(&str, Json); N]) -> Object {
    fields
        .into_iter()
        .map(|(key, value)| (key.to_owned(), value))
        .collect()
}

/// A counter keyed by text, written as an object of counts.
pub(crate) fn counts(counter: &BTreeMap<String, i64>) -> Json {
    Json::Object(
        counter
            .iter()
            .map(|(key, count)| (key.clone(), Json::Int(*count)))
            .collect(),
    )
}

fn write_string(value: &str, out: &mut Vec<u8>) {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    out.push(b'"');
    for byte in value.bytes() {
        match byte {
            b'"' => out.extend_from_slice(b"\\\""),
            b'\\' => out.extend_from_slice(b"\\\\"),
            b'\n' => out.extend_from_slice(b"\\n"),
            b'\r' => out.extend_from_slice(b"\\r"),
            b'\t' => out.extend_from_slice(b"\\t"),
            0x08 => out.extend_from_slice(b"\\b"),
            0x0c => out.extend_from_slice(b"\\f"),
            0..=0x1f => {
                out.extend_from_slice(b"\\u00");
                out.push(HEX[usize::from(byte >> 4)]);
                out.push(HEX[usize::from(byte & 15)]);
            }
            // With ensure_ascii off, every other character is written as itself.
            _ => out.push(byte),
        }
    }
    out.push(b'"');
}

/// The shortest decimal digits that read back as `value`, and the power of ten of the first digit.
///
/// Rust's `{:e}` already prints the shortest digits. It differs from Python in one case: when the
/// exact value lies halfway between two equally short candidates, such as 562949953421312.25
/// between ...312.2 and ...312.3. Rust rounds that half up. Python keeps the candidate whose last
/// digit is even, so that case is decided here.
fn shortest_digits(value: f64) -> (String, i32) {
    fn parts(scientific: &str) -> (String, i32) {
        let (mantissa, exponent) = scientific.split_once('e').expect("exponent form");
        (
            mantissa.chars().filter(|c| *c != '.').collect(),
            exponent.parse().expect("decimal exponent"),
        )
    }
    let shortest = parts(&format!("{value:e}"));
    let count = shortest.0.len();
    // One more digit than the shortest form. A half shows as a final 5.
    if !format!("{value:.count$e}")
        .split_once('e')
        .is_some_and(|(mantissa, _)| mantissa.ends_with('5'))
    {
        return shortest;
    }
    // No double has more than 767 significant digits, so this is the exact value.
    let (exact, exponent) = parts(&format!("{value:.800e}"));
    if exact.as_bytes()[count] != b'5' || exact.bytes().skip(count + 1).any(|digit| digit != b'0') {
        return shortest;
    }
    let lower = exact[..count].to_owned();
    let mut upper = lower.clone().into_bytes();
    let mut upper_exponent = exponent;
    match upper.iter().rposition(|digit| *digit != b'9') {
        Some(at) => {
            upper[at] += 1;
            upper.truncate(at + 1);
        }
        None => {
            upper = vec![b'1'];
            upper_exponent += 1;
        }
    }
    let upper = String::from_utf8(upper).expect("ASCII digits");
    let reads_back = |digits: &str, exponent: i32| {
        format!("0.{digits}e{}", exponent + 1).parse::<f64>() == Ok(value)
    };
    let even = (lower.as_bytes()[count - 1] - b'0') % 2 == 0;
    match (
        reads_back(&lower, exponent),
        reads_back(&upper, upper_exponent),
    ) {
        (true, true) if even => (lower, exponent),
        (true, false) => (lower, exponent),
        (_, true) => (upper, upper_exponent),
        (false, false) => shortest,
    }
}

/// Python's `repr(float)`: the shortest digits that read back as the same value, written without
/// an exponent when the decimal point falls in the sixteen places Python keeps in fixed form.
pub(crate) fn float_repr(value: f64) -> String {
    debug_assert!(value.is_finite());
    if value == 0.0 {
        return if value.is_sign_negative() {
            "-0.0"
        } else {
            "0.0"
        }
        .to_owned();
    }
    let (digits, exponent) = shortest_digits(value.abs());
    let point = exponent + 1;
    let count = digits.len() as i32;
    let mut out = String::with_capacity(24);
    if value < 0.0 {
        out.push('-');
    }
    if -4 < point && point <= 16 {
        if point <= 0 {
            out.push_str("0.");
            out.extend(std::iter::repeat_n('0', (-point) as usize));
            out.push_str(&digits);
        } else if point >= count {
            out.push_str(&digits);
            out.extend(std::iter::repeat_n('0', (point - count) as usize));
            out.push_str(".0");
        } else {
            out.push_str(&digits[..point as usize]);
            out.push('.');
            out.push_str(&digits[point as usize..]);
        }
    } else {
        out.push_str(&digits[..1]);
        if count > 1 {
            out.push('.');
            out.push_str(&digits[1..]);
        }
        let power = point - 1;
        out.push('e');
        out.push(if power < 0 { '-' } else { '+' });
        out.push_str(&format!("{:02}", power.abs()));
    }
    out
}

/// A document read from a database column. Only the shapes the exporter inspects are kept apart.
#[derive(Clone, Debug, PartialEq)]
pub(crate) enum Parsed {
    Null,
    Bool,
    /// `None` when the integer does not fit in 64 bits, which is outside every accepted range.
    Int(Option<i64>),
    Float,
    Str(Text),
    Array(Vec<Parsed>),
    Object(Vec<(Text, Parsed)>),
}

#[derive(Clone, Debug, PartialEq)]
pub(crate) struct Text {
    pub(crate) value: String,
    /// The text had a `\uD800`-`\uDFFF` escape without its partner. Python keeps such a string, and
    /// the exporter refuses it where it would be written out.
    pub(crate) lone_surrogate: bool,
}

/// Python stops with RecursionError far deeper than this. Every shape the exporter accepts is at
/// most two levels deep, so a deeper document is refused either way.
const MAX_DEPTH: usize = 64;

/// `strict_json` for text: `None` for anything `json.loads` refuses, including a repeated key.
pub(crate) fn parse(text: &str) -> Option<Parsed> {
    let mut reader = Reader {
        bytes: text.as_bytes(),
        at: 0,
    };
    reader.whitespace();
    let value = reader.value(0)?;
    reader.whitespace();
    (reader.at == reader.bytes.len()).then_some(value)
}

struct Reader<'a> {
    bytes: &'a [u8],
    at: usize,
}

impl Reader<'_> {
    fn peek(&self) -> Option<u8> {
        self.bytes.get(self.at).copied()
    }

    fn whitespace(&mut self) {
        while matches!(self.peek(), Some(b' ' | b'\t' | b'\n' | b'\r')) {
            self.at += 1;
        }
    }

    fn literal(&mut self, word: &str) -> bool {
        let matched = self.bytes[self.at..].starts_with(word.as_bytes());
        if matched {
            self.at += word.len();
        }
        matched
    }

    fn value(&mut self, depth: usize) -> Option<Parsed> {
        match self.peek()? {
            b'"' => {
                self.at += 1;
                self.string().map(Parsed::Str)
            }
            b'{' => {
                self.at += 1;
                self.object(depth + 1)
            }
            b'[' => {
                self.at += 1;
                self.array(depth + 1)
            }
            b'n' => self.literal("null").then_some(Parsed::Null),
            b't' => self.literal("true").then_some(Parsed::Bool),
            b'f' => self.literal("false").then_some(Parsed::Bool),
            // NaN, Infinity and -Infinity reach parse_constant, which the exporter makes an error.
            _ => self.number(),
        }
    }

    fn object(&mut self, depth: usize) -> Option<Parsed> {
        if depth > MAX_DEPTH {
            return None;
        }
        let mut fields: Vec<(Text, Parsed)> = Vec::new();
        self.whitespace();
        if self.peek()? == b'}' {
            self.at += 1;
            return Some(Parsed::Object(fields));
        }
        loop {
            if self.peek()? != b'"' {
                return None;
            }
            self.at += 1;
            let key = self.string()?;
            self.whitespace();
            if self.peek()? != b':' {
                return None;
            }
            self.at += 1;
            self.whitespace();
            let value = self.value(depth)?;
            if fields.iter().any(|(seen, _)| *seen == key) {
                return None;
            }
            fields.push((key, value));
            self.whitespace();
            match self.peek()? {
                b'}' => {
                    self.at += 1;
                    return Some(Parsed::Object(fields));
                }
                b',' => {
                    self.at += 1;
                    self.whitespace();
                }
                _ => return None,
            }
        }
    }

    fn array(&mut self, depth: usize) -> Option<Parsed> {
        if depth > MAX_DEPTH {
            return None;
        }
        let mut items = Vec::new();
        self.whitespace();
        if self.peek()? == b']' {
            self.at += 1;
            return Some(Parsed::Array(items));
        }
        loop {
            items.push(self.value(depth)?);
            self.whitespace();
            match self.peek()? {
                b']' => {
                    self.at += 1;
                    return Some(Parsed::Array(items));
                }
                b',' => {
                    self.at += 1;
                    self.whitespace();
                }
                _ => return None,
            }
        }
    }

    fn digits(&mut self) -> usize {
        let start = self.at;
        while matches!(self.peek(), Some(b'0'..=b'9')) {
            self.at += 1;
        }
        self.at - start
    }

    fn number(&mut self) -> Option<Parsed> {
        let start = self.at;
        if self.peek() == Some(b'-') {
            self.at += 1;
        }
        match self.peek()? {
            // A zero ends the integer part. Further digits are left over and fail the caller.
            b'0' => self.at += 1,
            b'1'..=b'9' => {
                self.digits();
            }
            _ => return None,
        }
        let integer_end = self.at;
        if self.peek() == Some(b'.') {
            self.at += 1;
            if self.digits() == 0 {
                self.at = integer_end;
            }
        }
        let fraction_end = self.at;
        if matches!(self.peek(), Some(b'e' | b'E')) {
            self.at += 1;
            if matches!(self.peek(), Some(b'+' | b'-')) {
                self.at += 1;
            }
            if self.digits() == 0 {
                self.at = fraction_end;
            }
        }
        if self.at > integer_end {
            return Some(Parsed::Float);
        }
        let text = std::str::from_utf8(&self.bytes[start..self.at]).ok()?;
        Some(Parsed::Int(text.parse::<i64>().ok()))
    }

    fn hex4(&self, at: usize) -> Option<u32> {
        let digits = self.bytes.get(at..at + 4)?;
        digits.iter().try_fold(0u32, |value, digit| {
            Some(value << 4 | char::from(*digit).to_digit(16)?)
        })
    }

    /// The text after an opening quote, up to and including its closing quote.
    fn string(&mut self) -> Option<Text> {
        let mut value: Vec<u8> = Vec::new();
        let mut lone_surrogate = false;
        loop {
            let byte = self.peek()?;
            self.at += 1;
            match byte {
                b'"' => break,
                0..=0x1f => return None,
                b'\\' => {
                    let escape = self.peek()?;
                    self.at += 1;
                    let character = match escape {
                        b'"' => '"',
                        b'\\' => '\\',
                        b'/' => '/',
                        b'b' => '\u{8}',
                        b'f' => '\u{c}',
                        b'n' => '\n',
                        b'r' => '\r',
                        b't' => '\t',
                        b'u' => {
                            let mut unit = self.hex4(self.at)?;
                            self.at += 4;
                            if (0xd800..0xdc00).contains(&unit)
                                && self.bytes.get(self.at..self.at + 2) == Some(b"\\u")
                            {
                                if let Some(low @ 0xdc00..=0xdfff) = self.hex4(self.at + 2) {
                                    unit = 0x10000 + ((unit - 0xd800) << 10) + (low - 0xdc00);
                                    self.at += 6;
                                }
                            }
                            char::from_u32(unit).unwrap_or_else(|| {
                                lone_surrogate = true;
                                char::REPLACEMENT_CHARACTER
                            })
                        }
                        _ => return None,
                    };
                    value.extend_from_slice(character.encode_utf8(&mut [0; 4]).as_bytes());
                }
                _ => value.push(byte),
            }
        }
        // Escapes and quotes are ASCII, so the copied bytes keep the input's valid UTF-8 sequences whole.
        Some(Text {
            value: String::from_utf8(value).ok()?,
            lone_surrogate,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    // (bits of the double, repr(float) in CPython 3.14)
    const PYTHON_REPR: &[(u64, &str)] = &[
        (0x4302bd1c3611ce22, "659309805582788.2"),
        (0xc302bd1c3611ce22, "-659309805582788.2"),
        (0x4300000000000002, "562949953421312.2"),
        (0x4300000000000006, "562949953421312.8"),
        (0x4310000000000002, "1125899906842624.5"),
        (0x4320000000000001, "2251799813685248.5"),
        (0x42d0000000000002, "70368744177664.03"),
        (0x42f0000000000001, "281474976710656.06"),
        (0x42e0000000000000, "140737488355328.0"),
        (0x42c0000000000040, "35184372088832.5"),
        (0x4023000000000000, "9.5"),
        (0x3fe0000000000000, "0.5"),
        (0x4004000000000000, "2.5"),
        (0x4021000000000000, "8.5"),
        (0x44b52d02c7e14af6, "1e+23"),
        (0x44b52d02c7e14af6, "1e+23"),
        (0x4011666666666666, "4.35"),
        (0x3fc3333333333333, "0.15"),
        (0x4005666666666666, "2.675"),
        (0x3ff0147ae147ae14, "1.005"),
        (0x0000000000000003, "1.5e-323"),
        (0x3fc0000000000000, "0.125"),
        (0x3fd8000000000000, "0.375"),
        (0x3ff4000000000000, "1.25"),
        (0x4330000000000000, "4503599627370496.0"),
        (0x4340000000000000, "9007199254740992.0"),
        (0x431079373eecf88a, "1159219453312546.5"),
        (0x4317123f7bcb8132, "1623497083379788.5"),
        (0x43262823cb91ce37, "3118291845965595.5"),
        (0x432afda8f1446bea, "3798625719301621.0"),
        (0x4324ed71bd69fe29, "2945286149570324.5"),
        (0x43210616ec1d7da0, "2395885062242000.0"),
        (0x432af421076ce2ef, "3793386045075831.5"),
        (0x4328e4a777330bdb, "3503403675780589.5"),
        (0x4300107be2ffa6e8, "565215487849693.0"),
        (0x42db8c8a62332550, "121161724251285.25"),
        (0x42f453b79a85a8ec, "357596723174030.75"),
        (0x4307eb7639f621ec, "841602184430653.5"),
        (0x431bda4e7814e8a2, "1959963732032040.5"),
        (0x43087e567e3ecb50, "861788673923434.0"),
        (0x42ea9afc599f4b40, "234023688141402.0"),
        (0x4300150925db9e8a, "565841082676177.2"),
        (0x430775db035b7399, "825438497369715.1"),
        (0x42fa3f246ef73544, "461735944221524.25"),
        (0x42e78e411e30a074, "207197962339587.62"),
        (0x430bd239ea959c21, "978871320228740.1"),
        (0x42f90c8b880d2a8a, "440666740019880.6"),
        (0x430871b128dbd25e, "860050643712587.8"),
        (0x42d2ea1e608e9ab8, "83186965166698.88"),
        (0x4303d60d238642ea, "697922059552861.2"),
        (0x42ec98313c22bc96, "251519893050852.7"),
        (0x42d12d4481bd7198, "75544482215366.38"),
        (0x42ff2d6300745130, "548476719416595.0"),
        (0x428dc36f8a30d500, "4090653394458.625"),
        (0x42f8d147359eeefb, "436593950846703.7"),
        (0x42fec95c3729c619, "541602950061153.56"),
        (0x42d57acbedffccdc, "94468606263091.44"),
        (0x42d58f5f7d587600, "94822106227160.0"),
        (0x42d432dc941fceba, "88834726461242.9"),
        (0x42c9b537d88dafc8, "56532233427807.56"),
        (0x42ec192a8a0a8c96, "247155307598948.7"),
        (0x42e415fbad864c44, "176677194576482.12"),
        (0x42c780e8d1b1b8ac, "51684858618737.34"),
        (0x42ef0e6af0e3cd97, "273174273400428.72"),
        (0x42c97356c337a45c, "55966335135560.72"),
        (0x42eef211f770c226, "272200258782737.2"),
        (0x42c8a6bbc9988264, "54208788377860.78"),
        (0x428816898fadbe00, "3310634530231.75"),
        (0x42caadd4b8ede314, "58667801107398.16"),
        (0x42de02032a7c1880, "131975967535202.0"),
        (0x42c1024a4a9970c8, "37403068019425.56"),
        (0x42c55d1a2159fe00, "46979229070332.0"),
        (0x42da38244d25deb3, "115313718105978.8"),
        (0x42d2d1ab9a656aaf, "82766945949098.73"),
        (0x3ff8000000000000, "1.5"),
        (0x3ff4000000000000, "1.25"),
        (0x4002000000000000, "2.25"),
        (0x4001000000000000, "2.125"),
        (0x4010800000000000, "4.125"),
        (0x4010400000000000, "4.0625"),
        (0x4020200000000000, "8.0625"),
        (0x4020100000000000, "8.03125"),
        (0x4030080000000000, "16.03125"),
        (0x4030040000000000, "16.015625"),
        (0x4040020000000000, "32.015625"),
        (0x4040010000000000, "32.0078125"),
        (0x4050008000000000, "64.0078125"),
        (0x4050004000000000, "64.00390625"),
        (0x4060002000000000, "128.00390625"),
        (0x4060001000000000, "128.001953125"),
        (0x4070000800000000, "256.001953125"),
        (0x4070000400000000, "256.0009765625"),
        (0x4080000200000000, "512.0009765625"),
        (0x4080000100000000, "512.00048828125"),
        (0x4090000080000000, "1024.00048828125"),
        (0x4090000040000000, "1024.000244140625"),
        (0x40a0000020000000, "2048.000244140625"),
        (0x40a0000010000000, "2048.0001220703125"),
        (0x40b0000008000000, "4096.0001220703125"),
        (0x40b0000004000000, "4096.000061035156"),
        (0x40c0000002000000, "8192.000061035156"),
        (0x40c0000001000000, "8192.000030517578"),
        (0x40d0000000800000, "16384.000030517578"),
        (0x40d0000000400000, "16384.00001525879"),
        (0x40e0000000200000, "32768.00001525879"),
        (0x40e0000000100000, "32768.000007629395"),
        (0x40f0000000080000, "65536.0000076294"),
        (0x40f0000000040000, "65536.0000038147"),
        (0x4100000000020000, "131072.0000038147"),
        (0x4100000000010000, "131072.00000190735"),
        (0x4110000000008000, "262144.00000190735"),
        (0x4110000000004000, "262144.0000009537"),
        (0x4120000000002000, "524288.0000009537"),
        (0x4120000000001000, "524288.0000004768"),
        (0x4130000000000800, "1048576.0000004768"),
        (0x4130000000000400, "1048576.0000002384"),
        (0x4140000000000200, "2097152.0000002384"),
        (0x4140000000000100, "2097152.000000119"),
        (0x4150000000000080, "4194304.000000119"),
        (0x4150000000000040, "4194304.00000006"),
        (0x4160000000000020, "8388608.00000006"),
        (0x4160000000000010, "8388608.00000003"),
        (0x4170000000000008, "16777216.00000003"),
        (0x4170000000000004, "16777216.000000015"),
        (0x4180000000000002, "33554432.000000015"),
        (0x4180000000000001, "33554432.00000001"),
        (0x4190000000000000, "67108864.0"),
        (0x4190000000000000, "67108864.0"),
        (0x41a0000000000000, "134217728.0"),
        (0x41a0000000000000, "134217728.0"),
        (0x41b0000000000000, "268435456.0"),
        (0x41b0000000000000, "268435456.0"),
        (0x41c0000000000000, "536870912.0"),
    ];

    #[test]
    fn floats_between_two_short_forms_round_to_the_even_digit_like_python() {
        for (bits, expected) in PYTHON_REPR {
            assert_eq!(float_repr(f64::from_bits(*bits)), *expected, "{bits:#018x}");
        }
        assert!(PYTHON_REPR
            .iter()
            .any(|(_, text)| *text == "562949953421312.2"));
    }

    #[test]
    fn floats_print_as_python_repr() {
        for (value, expected) in [
            (0.0, "0.0"),
            (-0.0, "-0.0"),
            (1.0, "1.0"),
            (-1.5, "-1.5"),
            (100.0000000001, "100.0000000001"),
            (99.9999999999, "99.9999999999"),
            (0.1, "0.1"),
            (0.0001, "0.0001"),
            (0.00001, "1e-05"),
            (1.5e-7, "1.5e-07"),
            (1e15, "1000000000000000.0"),
            (9999999999999998.0, "9999999999999998.0"),
            (1e16, "1e+16"),
            (1.2345678901234568e17, "1.2345678901234568e+17"),
            (1e22, "1e+22"),
            (1.5e300, "1.5e+300"),
            (5e-324, "5e-324"),
            (f64::MAX, "1.7976931348623157e+308"),
            (f64::MIN_POSITIVE, "2.2250738585072014e-308"),
            (123456.789, "123456.789"),
            (1024.0, "1024.0"),
        ] {
            assert_eq!(float_repr(value), expected);
        }
    }

    #[test]
    fn strings_escape_only_what_python_escapes() {
        let all_controls: String = (0u8..0x20).map(char::from).collect();
        let text = format!("{all_controls}\"\\/\u{7f}\u{80}é日本\u{2028}\u{1f680}");
        let expected = concat!(
            "\"\\u0000\\u0001\\u0002\\u0003\\u0004\\u0005\\u0006\\u0007\\b\\t\\n\\u000b\\f\\r\\u000e\\u000f",
            "\\u0010\\u0011\\u0012\\u0013\\u0014\\u0015\\u0016\\u0017\\u0018\\u0019\\u001a\\u001b\\u001c\\u001d",
            "\\u001e\\u001f\\\"\\\\/\u{7f}\u{80}é日本\u{2028}\u{1f680}\""
        );
        assert_eq!(
            String::from_utf8(Json::str(&text).canonical()).unwrap(),
            expected
        );
    }

    #[test]
    fn objects_sort_keys_by_code_point_and_arrays_keep_order() {
        let value = Json::Object(object([
            (
                "b",
                Json::Array(vec![Json::Int(2), Json::Int(-1), Json::Null]),
            ),
            ("B", Json::Bool(true)),
            ("é", Json::Bool(false)),
            ("a", Json::Float(1.0)),
            ("\u{1f680}", Json::Int(i64::MIN)),
            ("\u{ffff}", Json::Object(Object::new())),
        ]));
        assert_eq!(
            String::from_utf8(value.canonical()).unwrap(),
            "{\"B\":true,\"a\":1.0,\"b\":[2,-1,null],\"é\":false,\"\u{ffff}\":{},\"\u{1f680}\":-9223372036854775808}"
        );
    }

    fn text(value: &str) -> Parsed {
        Parsed::Str(Text {
            value: value.to_owned(),
            lone_surrogate: false,
        })
    }

    #[test]
    fn reads_what_python_reads() {
        assert_eq!(parse(" [ ] "), Some(Parsed::Array(vec![])));
        assert_eq!(parse("\t{\n}\r"), Some(Parsed::Object(vec![])));
        assert_eq!(
            parse(r#"["a","\u00e9\n\/","\ud83d\ude80"]"#),
            Some(Parsed::Array(vec![
                text("a"),
                text("é\n/"),
                text("\u{1f680}")
            ]))
        );
        assert_eq!(
            parse("[0,-0,12,-7,1.5,1e3,2E-2,99999999999999999999]"),
            Some(Parsed::Array(vec![
                Parsed::Int(Some(0)),
                Parsed::Int(Some(0)),
                Parsed::Int(Some(12)),
                Parsed::Int(Some(-7)),
                Parsed::Float,
                Parsed::Float,
                Parsed::Float,
                Parsed::Int(None),
            ]))
        );
        assert_eq!(
            parse("[true,false,null]"),
            Some(Parsed::Array(vec![
                Parsed::Bool,
                Parsed::Bool,
                Parsed::Null
            ]))
        );
        let Some(Parsed::Array(items)) = parse(r#"["\ud800","\ud800\u0041","\udc00\ud800"]"#)
        else {
            panic!()
        };
        assert!(items.iter().all(|item| matches!(
            item,
            Parsed::Str(Text {
                lone_surrogate: true,
                ..
            })
        )));
    }

    #[test]
    fn refuses_what_python_refuses() {
        for input in [
            "",
            " ",
            "[",
            "]",
            "[1,]",
            "[,1]",
            "[1 2]",
            "{",
            "{\"a\"}",
            "{\"a\":}",
            "{\"a\":1,}",
            "{a:1}",
            "{\"a\":1,\"a\":2}",
            "{\"a\":1 \"b\":2}",
            "'a'",
            "\"a",
            "\"\t\"",
            "\"\\x41\"",
            "\"\\u12\"",
            "\"\\u12g4\"",
            "\"\\ud83d\\uzzzz\"",
            "01",
            "-",
            "+1",
            ".5",
            "1.",
            "1e",
            "1e+",
            "0x10",
            "NaN",
            "Infinity",
            "-Infinity",
            "[NaN]",
            "nul",
            "True",
            "[] []",
            "[]x",
            "\u{feff}[]",
            "\u{a0}[]",
            "\u{b}[]",
        ] {
            assert_eq!(parse(input), None, "{input:?}");
        }
        let deep = "[".repeat(MAX_DEPTH + 1) + &"]".repeat(MAX_DEPTH + 1);
        assert_eq!(parse(&deep), None);
    }
}
