use swc_common::{
    comments::{Comments, SingleThreadedComments},
    source_map::{DefaultSourceMapGenConfig, SourceMapGenConfig},
    sync::Lrc,
    BytePos, FileName, LineCol, SourceFile, SourceMap,
};
use swc_ecma_ast::{EsVersion, Module, Program, Script};
use swc_ecma_codegen::{text_writer::JsWriter, Config as CodegenConfig, Emitter};
use swc_ecma_parser::{
    error::Error as ParseError, lexer::Lexer, EsSyntax, Parser, StringInput, Syntax, TsSyntax,
};
use swc_sourcemap::SourceMap as RawSourceMap;

use crate::protocol::{LowerError, TransformedSource, MAX_SOURCE_BYTES};

pub struct ParsedUnit<T> {
    pub cm: Lrc<SourceMap>,
    pub fm: Lrc<SourceFile>,
    pub comments: SingleThreadedComments,
    pub ast: T,
}

pub fn check_source_limit(source: &str) -> Result<(), LowerError> {
    if source.len() > MAX_SOURCE_BYTES {
        return Err(LowerError::Protocol(format!(
            "Source exceeds {} byte compiler limit",
            MAX_SOURCE_BYTES
        )));
    }
    Ok(())
}

pub fn format_parse_error(error: &ParseError) -> String {
    error.kind().msg().into_owned()
}

pub fn es_syntax(allow_return_outside_function: bool) -> Syntax {
    Syntax::Es(EsSyntax {
        allow_return_outside_function,
        allow_super_outside_method: false,
        import_attributes: true,
        decorators: false,
        decorators_before_export: false,
        export_default_from: false,
        fn_bind: false,
        explicit_resource_management: true,
        auto_accessors: true,
        ..Default::default()
    })
}

pub fn ts_syntax() -> Syntax {
    Syntax::Typescript(TsSyntax {
        tsx: false,
        decorators: true,
        dts: false,
        no_early_errors: false,
        disallow_ambiguous_jsx_like: false,
    })
}

pub fn parse_module(source: &str, filename: &str) -> Result<ParsedUnit<Module>, LowerError> {
    check_source_limit(source)?;
    let cm: Lrc<SourceMap> = Default::default();
    let fm = cm.new_source_file(
        Lrc::new(FileName::Custom(filename.to_string())),
        source.to_string(),
    );
    let comments = SingleThreadedComments::default();
    let lexer = Lexer::new(
        es_syntax(false),
        EsVersion::latest(),
        StringInput::from(&*fm),
        Some(&comments),
    );
    let mut parser = Parser::new_from(lexer);
    let module = parser
        .parse_module()
        .map_err(|err| LowerError::Syntax(format_parse_error(&err)))?;
    if let Some(err) = parser.take_errors().into_iter().next() {
        return Err(LowerError::Syntax(format_parse_error(&err)));
    }
    Ok(ParsedUnit {
        cm,
        fm,
        comments,
        ast: module,
    })
}

pub fn parse_script(
    source: &str,
    filename: &str,
    allow_return_outside_function: bool,
) -> Result<ParsedUnit<Script>, LowerError> {
    check_source_limit(source)?;
    let cm: Lrc<SourceMap> = Default::default();
    let fm = cm.new_source_file(
        Lrc::new(FileName::Custom(filename.to_string())),
        source.to_string(),
    );
    let comments = SingleThreadedComments::default();
    let lexer = Lexer::new(
        es_syntax(allow_return_outside_function),
        EsVersion::latest(),
        StringInput::from(&*fm),
        Some(&comments),
    );
    let mut parser = Parser::new_from(lexer);
    let script = parser
        .parse_script()
        .map_err(|err| LowerError::Syntax(format_parse_error(&err)))?;
    if let Some(err) = parser.take_errors().into_iter().next() {
        return Err(LowerError::Syntax(format_parse_error(&err)));
    }
    Ok(ParsedUnit {
        cm,
        fm,
        comments,
        ast: script,
    })
}

pub fn parse_typescript_program(
    source: &str,
    filename: &str,
) -> Result<ParsedUnit<Program>, LowerError> {
    check_source_limit(source)?;
    let cm: Lrc<SourceMap> = Default::default();
    let fm = cm.new_source_file(
        Lrc::new(FileName::Custom(filename.to_string())),
        source.to_string(),
    );
    let comments = SingleThreadedComments::default();
    let lexer = Lexer::new(
        ts_syntax(),
        EsVersion::latest(),
        StringInput::from(&*fm),
        Some(&comments),
    );
    let mut parser = Parser::new_from(lexer);
    let program = parser
        .parse_program()
        .map_err(|err| LowerError::Syntax(format_parse_error(&err)))?;
    if let Some(err) = parser.take_errors().into_iter().next() {
        return Err(LowerError::Syntax(format_parse_error(&err)));
    }
    Ok(ParsedUnit {
        cm,
        fm,
        comments,
        ast: program,
    })
}

struct InlineContentMapConfig;

impl SourceMapGenConfig for InlineContentMapConfig {
    fn file_name_to_source(&self, f: &FileName) -> String {
        DefaultSourceMapGenConfig.file_name_to_source(f)
    }

    fn inline_sources_content(&self, _: &FileName) -> bool {
        true
    }
}

pub fn emit_program(
    cm: &Lrc<SourceMap>,
    comments: Option<&dyn Comments>,
    program: &Program,
    input_source_map: Option<&str>,
    original_source: Option<(&str, &str)>,
) -> Result<TransformedSource, LowerError> {
    let mut buf = Vec::new();
    let mut src_map_buf: Vec<(BytePos, LineCol)> = Vec::new();
    {
        let writer = JsWriter::new(cm.clone(), "\n", &mut buf, Some(&mut src_map_buf));
        let mut emitter = Emitter {
            cfg: CodegenConfig::default().with_target(EsVersion::latest()),
            cm: cm.clone(),
            comments,
            wr: writer,
        };
        emitter
            .emit_program(program)
            .map_err(|err| LowerError::Protocol(format!("Codegen failed: {err}")))?;
    }

    let code = String::from_utf8(buf)
        .map_err(|err| LowerError::Protocol(format!("Codegen emitted invalid UTF-8: {err}")))?;

    let orig = match input_source_map {
        Some(raw) => Some(
            RawSourceMap::from_slice(raw.as_bytes())
                .map_err(|err| LowerError::Protocol(format!("Invalid input source map: {err}")))?,
        ),
        None => None,
    };

    let mut raw_map = cm.build_source_map(&src_map_buf, orig, InlineContentMapConfig);
    if raw_map.get_source_count() == 0 {
        if let Some((filename, source_text)) = original_source {
            let mut builder = swc_sourcemap::SourceMapBuilder::new(None);
            let id = builder.add_source(filename.to_string().into());
            builder.set_source_contents(id, Some(source_text.to_string().into()));
            raw_map = builder.into_sourcemap();
        }
    }

    let mut map_bytes = Vec::new();
    raw_map
        .to_writer(&mut map_bytes)
        .map_err(|err| LowerError::Protocol(format!("Source map serialization failed: {err}")))?;
    let map = String::from_utf8(map_bytes)
        .map_err(|err| LowerError::Protocol(format!("Source map is invalid UTF-8: {err}")))?;

    Ok(TransformedSource { code, map })
}
