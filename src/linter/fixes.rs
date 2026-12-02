//! Conservative automatic editing of diagnostic spans.
use super::{Fix, LintDiagnostic};

/// Only apply edits whose semantics have been audited. In particular, the upstream
/// mustache rule sometimes returns the span of an entire attribute, not its value.
fn safe_fix<'a>(source: &str, diagnostic: &'a LintDiagnostic) -> Option<&'a Fix> {
    let fix = diagnostic.fix.as_ref()?;
    let start = fix.span.start as usize;
    let end = fix.span.end as usize;
    let original = source.get(start..end)?;
    if original == fix.replacement {
        return None;
    }
    match diagnostic.rule_name {
        "svelte/no-useless-mustaches" => {
            // Plain text only: no HTML entities, escapes, markup, whitespace normalization,
            // attributes, or comments. All other cases remain diagnostics for manual review.
            let raw = &fix.replacement;
            let quoted = [format!("{{'{}'}}", raw), format!("{{\"{}\"}}", raw)];
            if !quoted.iter().any(|candidate| original == candidate)
                || raw.is_empty()
                || !raw
                    .chars()
                    .all(|c| c.is_alphanumeric() || c == '-' || c == '_')
            {
                return None;
            }
        }
        "svelte/shorthand-attribute"
        | "svelte/shorthand-directive"
        | "svelte/html-closing-bracket-spacing"
        | "svelte/no-spaces-around-equal-signs-in-attribute"
        | "svelte/first-attribute-linebreak"
        | "svelte/html-closing-bracket-new-line"
        | "svelte/max-attributes-per-line"
        | "svelte/mustache-spacing" => {}
        // Upstream proposed fixes are not automatically safe (e.g. prefer-const must
        // account for Svelte rune semantics). Enable more as parity fixtures prove them.
        _ => return None,
    }
    Some(fix)
}

/// Select nonoverlapping valid UTF-8 edits, then apply them right-to-left.
/// Rejected or overlapping diagnostics are left for the next lint pass.
pub fn apply_safe_fixes(source: &str, diagnostics: &[LintDiagnostic]) -> Option<String> {
    let mut candidates: Vec<_> = diagnostics
        .iter()
        .filter_map(|diagnostic| safe_fix(source, diagnostic))
        .collect();
    candidates.sort_by_key(|fix| (fix.span.start, fix.span.end));
    let mut accepted = Vec::<&Fix>::new();
    for fix in candidates {
        if accepted
            .last()
            .is_some_and(|prev| prev.span.end >= fix.span.start)
        {
            continue;
        }
        accepted.push(fix);
    }
    if accepted.is_empty() {
        return None;
    }
    let mut result = source.to_string();
    for fix in accepted.into_iter().rev() {
        result.replace_range(
            fix.span.start as usize..fix.span.end as usize,
            &fix.replacement,
        );
    }
    Some(result)
}

#[cfg(test)]
mod tests {
    use super::*;
    use oxc::span::Span;
    fn diagnostic(
        rule_name: &'static str,
        start: u32,
        end: u32,
        replacement: &str,
    ) -> LintDiagnostic {
        let span = Span::new(start, end);
        LintDiagnostic {
            rule_name,
            message: String::new(),
            span,
            fix: Some(Fix {
                span,
                replacement: replacement.into(),
            }),
        }
    }

    #[test]
    fn simple_mustache() {
        let source = "<p>{'Hello'}</p>";
        let ds = [diagnostic("svelte/no-useless-mustaches", 3, 12, "Hello")];
        assert_eq!(
            apply_safe_fixes(source, &ds).as_deref(),
            Some("<p>Hello</p>")
        );
    }

    #[test]
    fn rejects_attribute_markup_and_invalid_utf8() {
        let source = "<p title={'Hello'}>{'<b>'}ไทย</p>";
        let ds = [
            diagnostic("svelte/no-useless-mustaches", 3, 18, "Hello"),
            diagnostic("svelte/no-useless-mustaches", 19, 26, "<b>"),
            diagnostic("svelte/mustache-spacing", 27, 28, " "),
            diagnostic("svelte/mustache-spacing", 900, 901, " "),
        ];
        assert!(apply_safe_fixes(source, &ds).is_none());
    }

    #[test]
    fn overlapping_edits_are_not_combined() {
        let ds = [
            diagnostic("svelte/mustache-spacing", 1, 3, " "),
            diagnostic("svelte/mustache-spacing", 2, 4, " "),
            diagnostic("svelte/mustache-spacing", 5, 6, " "),
        ];
        assert_eq!(apply_safe_fixes("abcdefg", &ds).as_deref(), Some("a de g"));
    }
}
