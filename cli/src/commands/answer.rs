//! `answer` and `answer-receipt` (#4352): deliver the option a user explicitly chose for ONE open
//! native question from an attention snapshot, under a key the caller picked before sending, and
//! read that answer's receipt back. Both print the receipt as JSON and exit 0 whenever the server
//! produced one — the caller decides on its `state`. A lost answer is never resent by the CLI.

use crate::api::types::QuestionAnswerRequest;
use crate::error::{CliError, Exit, Op, Result, Scope, api_error};
use crate::{Ctx, output};

const ANSWER: Op = Op::new("answer", Scope::Answer);
const RECEIPT: Op = Op::new("answer-receipt", Scope::Answer);

/// A full hyphenated session UUID, lowercased. Designations are refused: the answer is bound to
/// one known session, and resolving a name would need a wider read.
fn session_uuid(session: &str) -> Result<String> {
    let lower = session.trim().to_ascii_lowercase();
    match uuid::Uuid::parse_str(&lower) {
        Ok(id) if id.hyphenated().to_string() == lower => Ok(lower),
        _ => Err(CliError::new(
            Exit::Usage,
            format!("invalid session UUID: {session:?}"),
        )),
    }
}

fn answer_key(key: &str) -> Result<String> {
    let valid = !key.is_empty()
        && key.len() <= 128
        && key
            .chars()
            .next()
            .is_some_and(|c| c.is_ascii_alphanumeric())
        && key
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '.' | ':' | '-'));
    if valid {
        Ok(key.to_string())
    } else {
        Err(CliError::new(
            Exit::Usage,
            "--key must be 1-128 of A-Z a-z 0-9 _ . : - starting with a letter or digit",
        ))
    }
}

fn digest(name: &str, value: &str) -> Result<String> {
    if value.len() == 64
        && value
            .bytes()
            .all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
    {
        Ok(value.to_string())
    } else {
        Err(CliError::new(
            Exit::Usage,
            format!("--{name} must be the 64-character hex value from the attention snapshot"),
        ))
    }
}

pub struct AnswerInput<'a> {
    pub session: &'a str,
    pub decision: &'a str,
    pub revision: &'a str,
    pub option: i64,
    pub key: &'a str,
}

pub async fn answer(ctx: &mut Ctx<'_>, input: AnswerInput<'_>) -> Result<()> {
    let id = session_uuid(input.session)?;
    let body = QuestionAnswerRequest {
        key: answer_key(input.key)?
            .parse()
            .map_err(|_| CliError::new(Exit::Usage, "invalid --key"))?,
        decision_ref: digest("decision", input.decision)?
            .parse()
            .map_err(|_| CliError::new(Exit::Usage, "invalid --decision"))?,
        revision: digest("revision", input.revision)?
            .parse()
            .map_err(|_| CliError::new(Exit::Usage, "invalid --revision"))?,
        option_index: input.option,
    };
    ctx.guard()?;
    match ctx
        .client
        .answer_question()
        .id(id.as_str())
        .body(body)
        .send()
        .await
    {
        Ok(receipt) => output::json(&mut ctx.io.stdout, &receipt.into_inner()),
        Err(e) => Err(api_error(e, ANSWER).await),
    }
}

pub async fn receipt(ctx: &mut Ctx<'_>, session: &str, key: &str) -> Result<()> {
    let id = session_uuid(session)?;
    let key = answer_key(key)?;
    ctx.guard()?;
    match ctx
        .client
        .get_question_answer()
        .id(id.as_str())
        .key(key.as_str())
        .send()
        .await
    {
        Ok(receipt) => output::json(&mut ctx.io.stdout, &receipt.into_inner()),
        Err(e) => Err(api_error(e, RECEIPT).await),
    }
}
