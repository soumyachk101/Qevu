//! [INPUT]: A bounded arithmetic expression string validated against the calculator schema.
//! [OUTPUT]: A deterministic finite floating-point result and formatted string.
//! [POS]: Pure computation handler with explicit token, depth and step limits (no eval).
//! [PROTOCOL]: Update this header on change, then check AGENTS.md

use crate::ToolError;
use serde_json::{json, Value};

pub(crate) const MAX_EXPRESSION_BYTES: usize = 256;
const MAX_TOKENS: usize = 128;
const MAX_RECURSION_DEPTH: usize = 16;
const MAX_EVAL_STEPS: usize = 256;
const MAX_EXPONENT_ABS: f64 = 1000.0;

#[derive(Clone, Debug, PartialEq)]
enum Token {
    Number(f64),
    Ident(String),
    Plus,
    Minus,
    Star,
    Slash,
    Percent,
    Caret,
    LParen,
    RParen,
    Comma,
}

fn tokenize(input: &str) -> Result<Vec<Token>, ToolError> {
    if input.is_empty() || input.len() > MAX_EXPRESSION_BYTES || input.contains('\0') {
        return Err(ToolError::EvaluationFailed(
            "Expression length must be between 1 and 256 bytes".into(),
        ));
    }
    let bytes = input.as_bytes();
    let mut tokens = Vec::new();
    let mut i = 0;

    while i < bytes.len() {
        if tokens.len() >= MAX_TOKENS {
            return Err(ToolError::EvaluationFailed(
                "Expression exceeds maximum token limit".into(),
            ));
        }
        let b = bytes[i];
        if b.is_ascii_whitespace() {
            i += 1;
            continue;
        }
        match b {
            b'+' => {
                tokens.push(Token::Plus);
                i += 1;
            }
            b'-' => {
                tokens.push(Token::Minus);
                i += 1;
            }
            b'*' => {
                tokens.push(Token::Star);
                i += 1;
            }
            b'/' => {
                tokens.push(Token::Slash);
                i += 1;
            }
            b'%' => {
                tokens.push(Token::Percent);
                i += 1;
            }
            b'^' => {
                tokens.push(Token::Caret);
                i += 1;
            }
            b'(' => {
                tokens.push(Token::LParen);
                i += 1;
            }
            b')' => {
                tokens.push(Token::RParen);
                i += 1;
            }
            b',' => {
                tokens.push(Token::Comma);
                i += 1;
            }
            b'0'..=b'9' | b'.' => {
                let start = i;
                let mut seen_dot = b == b'.';
                i += 1;
                while i < bytes.len() {
                    let c = bytes[i];
                    if c.is_ascii_digit() {
                        i += 1;
                    } else if c == b'.' && !seen_dot {
                        seen_dot = true;
                        i += 1;
                    } else {
                        break;
                    }
                }
                if i < bytes.len() && (bytes[i] == b'e' || bytes[i] == b'E') {
                    let exp_pos = i;
                    i += 1;
                    if i < bytes.len() && (bytes[i] == b'+' || bytes[i] == b'-') {
                        i += 1;
                    }
                    let digits_start = i;
                    while i < bytes.len() && bytes[i].is_ascii_digit() {
                        i += 1;
                    }
                    if i == digits_start {
                        i = exp_pos;
                    }
                }
                let slice = &input[start..i];
                if slice == "." {
                    return Err(ToolError::EvaluationFailed(
                        "Invalid numeric literal '.'".into(),
                    ));
                }
                let value: f64 = slice.parse().map_err(|_| {
                    ToolError::EvaluationFailed("Invalid numeric literal in expression".into())
                })?;
                if !value.is_finite() {
                    return Err(ToolError::EvaluationFailed(
                        "Numeric literal must be finite".into(),
                    ));
                }
                tokens.push(Token::Number(value));
            }
            b'a'..=b'z' | b'A'..=b'Z' | b'_' => {
                let start = i;
                i += 1;
                while i < bytes.len()
                    && (bytes[i].is_ascii_alphanumeric() || bytes[i] == b'_')
                {
                    i += 1;
                }
                let ident = input[start..i].to_ascii_lowercase();
                tokens.push(Token::Ident(ident));
            }
            _ => {
                return Err(ToolError::EvaluationFailed(
                    "Unsupported character in expression".into(),
                ));
            }
        }
    }
    if tokens.is_empty() {
        return Err(ToolError::EvaluationFailed("Expression is empty".into()));
    }
    Ok(tokens)
}

struct Parser<'a> {
    tokens: &'a [Token],
    pos: usize,
    steps: usize,
}

impl<'a> Parser<'a> {
    fn new(tokens: &'a [Token]) -> Self {
        Self {
            tokens,
            pos: 0,
            steps: 0,
        }
    }

    fn tick(&mut self, depth: usize) -> Result<(), ToolError> {
        if depth > MAX_RECURSION_DEPTH {
            return Err(ToolError::EvaluationFailed(
                "Expression nesting exceeds maximum depth".into(),
            ));
        }
        self.steps += 1;
        if self.steps > MAX_EVAL_STEPS {
            return Err(ToolError::EvaluationFailed(
                "Expression exceeds evaluation step limit".into(),
            ));
        }
        Ok(())
    }

    fn peek(&self) -> Option<&Token> {
        self.tokens.get(self.pos)
    }

    fn next(&mut self) -> Option<&Token> {
        let tok = self.tokens.get(self.pos);
        if tok.is_some() {
            self.pos += 1;
        }
        tok
    }

    fn parse_expr(&mut self, depth: usize) -> Result<f64, ToolError> {
        self.tick(depth)?;
        let mut lhs = self.parse_term(depth + 1)?;
        while let Some(tok) = self.peek() {
            match tok {
                Token::Plus => {
                    self.next();
                    let rhs = self.parse_term(depth + 1)?;
                    lhs = checked_finite(lhs + rhs)?;
                }
                Token::Minus => {
                    self.next();
                    let rhs = self.parse_term(depth + 1)?;
                    lhs = checked_finite(lhs - rhs)?;
                }
                _ => break,
            }
        }
        Ok(lhs)
    }

    fn parse_term(&mut self, depth: usize) -> Result<f64, ToolError> {
        self.tick(depth)?;
        let mut lhs = self.parse_power(depth + 1)?;
        while let Some(tok) = self.peek() {
            match tok {
                Token::Star => {
                    self.next();
                    let rhs = self.parse_power(depth + 1)?;
                    lhs = checked_finite(lhs * rhs)?;
                }
                Token::Slash => {
                    self.next();
                    let rhs = self.parse_power(depth + 1)?;
                    if rhs == 0.0 {
                        return Err(ToolError::EvaluationFailed("Division by zero".into()));
                    }
                    lhs = checked_finite(lhs / rhs)?;
                }
                Token::Percent => {
                    self.next();
                    let rhs = self.parse_power(depth + 1)?;
                    if rhs == 0.0 {
                        return Err(ToolError::EvaluationFailed("Modulo by zero".into()));
                    }
                    lhs = checked_finite(lhs % rhs)?;
                }
                _ => break,
            }
        }
        Ok(lhs)
    }

    fn parse_power(&mut self, depth: usize) -> Result<f64, ToolError> {
        self.tick(depth)?;
        let base = self.parse_unary(depth + 1)?;
        if matches!(self.peek(), Some(Token::Caret)) {
            self.next();
            let exp = self.parse_power(depth + 1)?;
            if exp.abs() > MAX_EXPONENT_ABS {
                return Err(ToolError::EvaluationFailed(
                    "Exponent magnitude exceeds bound".into(),
                ));
            }
            return checked_finite(base.powf(exp));
        }
        Ok(base)
    }

    fn parse_unary(&mut self, depth: usize) -> Result<f64, ToolError> {
        self.tick(depth)?;
        match self.peek() {
            Some(Token::Plus) => {
                self.next();
                self.parse_unary(depth + 1)
            }
            Some(Token::Minus) => {
                self.next();
                checked_finite(-self.parse_unary(depth + 1)?)
            }
            _ => self.parse_primary(depth + 1),
        }
    }

    fn parse_primary(&mut self, depth: usize) -> Result<f64, ToolError> {
        self.tick(depth)?;
        match self.next().cloned() {
            Some(Token::Number(n)) => Ok(n),
            Some(Token::LParen) => {
                let value = self.parse_expr(depth + 1)?;
                match self.next() {
                    Some(Token::RParen) => Ok(value),
                    _ => Err(ToolError::EvaluationFailed(
                        "Expected closing parenthesis".into(),
                    )),
                }
            }
            Some(Token::Ident(name)) => {
                if matches!(self.peek(), Some(Token::LParen)) {
                    self.next();
                    let args = self.parse_args(depth + 1)?;
                    eval_function(&name, &args)
                } else {
                    match name.as_str() {
                        "pi" => Ok(std::f64::consts::PI),
                        "e" => Ok(std::f64::consts::E),
                        _ => Err(ToolError::EvaluationFailed(format!(
                            "Unknown identifier '{name}'"
                        ))),
                    }
                }
            }
            _ => Err(ToolError::EvaluationFailed(
                "Unexpected token in expression".into(),
            )),
        }
    }

    fn parse_args(&mut self, depth: usize) -> Result<Vec<f64>, ToolError> {
        self.tick(depth)?;
        let mut args = Vec::new();
        if matches!(self.peek(), Some(Token::RParen)) {
            self.next();
            return Ok(args);
        }
        loop {
            if args.len() >= 2 {
                return Err(ToolError::EvaluationFailed(
                    "Too many function arguments".into(),
                ));
            }
            args.push(self.parse_expr(depth + 1)?);
            match self.next() {
                Some(Token::Comma) => continue,
                Some(Token::RParen) => break,
                _ => {
                    return Err(ToolError::EvaluationFailed(
                        "Expected ',' or ')' in function call".into(),
                    ));
                }
            }
        }
        Ok(args)
    }
}

fn eval_function(name: &str, args: &[f64]) -> Result<f64, ToolError> {
    match (name, args) {
        ("sqrt", [x]) => {
            if *x < 0.0 {
                return Err(ToolError::EvaluationFailed(
                    "sqrt domain requires non-negative value".into(),
                ));
            }
            checked_finite(x.sqrt())
        }
        ("abs", [x]) => checked_finite(x.abs()),
        ("round", [x]) => checked_finite(x.round()),
        ("floor", [x]) => checked_finite(x.floor()),
        ("ceil", [x]) => checked_finite(x.ceil()),
        ("min", [a, b]) => checked_finite(a.min(*b)),
        ("max", [a, b]) => checked_finite(a.max(*b)),
        ("sqrt" | "abs" | "round" | "floor" | "ceil", _) => Err(ToolError::EvaluationFailed(
            format!("Function '{name}' requires 1 argument"),
        )),
        ("min" | "max", _) => Err(ToolError::EvaluationFailed(format!(
            "Function '{name}' requires 2 arguments"
        ))),
        _ => Err(ToolError::EvaluationFailed(format!(
            "Unsupported function '{name}'"
        ))),
    }
}

fn checked_finite(value: f64) -> Result<f64, ToolError> {
    if !value.is_finite() {
        return Err(ToolError::EvaluationFailed(
            "Calculation resulted in non-finite value".into(),
        ));
    }
    Ok(if value == 0.0 { 0.0 } else { value })
}

pub(crate) fn format_number(value: f64) -> String {
    let clean = if value == 0.0 { 0.0 } else { value };
    if clean.fract() == 0.0 && clean.abs() < 1e15 {
        format!("{clean:.0}")
    } else {
        let raw = format!("{clean:.12}");
        raw.trim_end_matches('0').trim_end_matches('.').to_owned()
    }
}

pub(crate) fn evaluate(expression: &str) -> Result<Value, ToolError> {
    let tokens = tokenize(expression)?;
    let mut parser = Parser::new(&tokens);
    let value = parser.parse_expr(0)?;
    if parser.pos != tokens.len() {
        return Err(ToolError::EvaluationFailed(
            "Unexpected trailing tokens in expression".into(),
        ));
    }
    let clean = checked_finite(value)?;
    Ok(json!({
        "expression": expression,
        "result": clean,
        "formatted": format_number(clean),
    }))
}
