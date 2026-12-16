/*
Copyright (c) 2017 The swc Project Developers

Permission is hereby granted, free of charge, to any
person obtaining a copy of this software and associated
documentation files (the "Software"), to deal in the
Software without restriction, including without
limitation the rights to use, copy, modify, merge,
publish, distribute, sublicense, and/or sell copies of
the Software, and to permit persons to whom the Software
is furnished to do so, subject to the following
conditions:

The above copyright notice and this permission notice
shall be included in all copies or substantial portions
of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF
ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED
TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A
PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT
SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY
CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION
OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR
IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER
DEALINGS IN THE SOFTWARE.
*/

use anyhow::Context;
use napi::bindgen_prelude::*;
use napi_derive::napi;
use next_minify::MinifyOptions;

use crate::util::MapErr;

pub struct MinifyTask {
    code: Option<String>,
    opts: MinifyOptions,
}

/// The result of `minify`. The `output` and `diagnostics` fields of SWC's `TransformOutput`
/// are kept for compatibility, and are always empty.
#[napi_derive::napi(object)]
#[derive(Debug)]
pub struct TransformOutput {
    pub code: String,
    pub map: Option<String>,

    pub output: Option<String>,
    pub diagnostics: std::vec::Vec<String>,
}

impl From<next_minify::MinifyOutput> for TransformOutput {
    fn from(other: next_minify::MinifyOutput) -> Self {
        Self {
            code: other.code,
            map: other.map,
            output: None,
            diagnostics: Vec::new(),
        }
    }
}

#[napi]
impl Task for MinifyTask {
    type Output = TransformOutput;

    type JsValue = TransformOutput;

    fn compute(&mut self) -> napi::Result<Self::Output> {
        let code = self.code.take().unwrap_or_default();

        next_minify::minify(&code, &self.opts)
            .map(TransformOutput::from)
            .convert_err()
    }

    fn resolve(&mut self, _: napi::Env, output: Self::Output) -> napi::Result<Self::JsValue> {
        Ok(output)
    }
}

/// Minifies a JavaScript file with SWC Next. `opts` is a JSON object with a subset of SWC's
/// `JsMinifyOptions`, see `next_minify::MinifyOptions`.
#[napi]
pub fn minify(
    input: Buffer,
    opts: Buffer,
    signal: Option<AbortSignal>,
) -> napi::Result<AsyncTask<MinifyTask>> {
    let code = String::from_utf8(input.into())
        .context("failed to convert input to string")
        .convert_err()?;
    let opts = serde_json::from_slice(&opts)?;

    let task = MinifyTask {
        code: Some(code),
        opts,
    };

    Ok(AsyncTask::with_optional_signal(task, signal))
}

#[napi]
pub fn minify_sync(input: Buffer, opts: Buffer) -> napi::Result<TransformOutput> {
    let code = String::from_utf8(input.into())
        .context("failed to convert input to string")
        .convert_err()?;
    let opts: MinifyOptions = serde_json::from_slice(&opts)?;

    next_minify::minify(&code, &opts)
        .map(TransformOutput::from)
        .convert_err()
}
