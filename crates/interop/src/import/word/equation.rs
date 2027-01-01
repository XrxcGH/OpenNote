//! Turning Word's equations (Office Math, ECMA-376 Part 1, 22.1) into the TeX that OpenNote's math is written in.

use super::styles::{child, children};
use crate::import::xmltree::{Element, Node};

/// Names that TeX sets upright with a command of their own.
const FUNCTIONS: [&str; 32] = [
    "arccos", "arcsin", "arctan", "arg", "cos", "cosh", "cot", "coth", "csc", "deg", "det", "dim", "exp", "gcd", "hom",
    "inf", "ker", "lg", "lim", "liminf", "limsup", "ln", "log", "max", "min", "Pr", "sec", "sin", "sinh", "sup", "tan",
    "tanh",
];

/// The TeX of a `m:oMath`. `None` when it is empty or holds something that has no TeX here, so that the caller can
/// report it instead of bringing in half of it.
pub(in crate::import) fn to_tex(math: &Element) -> Option<String> {
    let tex = row(math)?;
    let tex = tex.trim();
    (!tex.is_empty()).then(|| tex.to_owned())
}

/// The parts of an argument or an equation, one after the other.
fn row(parent: &Element) -> Option<String> {
    let mut out = String::new();
    for node in &parent.children {
        if let Node::Element(e) = node {
            push(&mut out, &part(e)?);
        }
    }
    Some(out)
}

/// Adds TeX after other TeX. A command such as `\alpha` needs a space before a letter.
fn push(out: &mut String, tex: &str) {
    let word = out.trim_end_matches(|c: char| c.is_ascii_alphabetic());
    if word.ends_with('\\') && word.len() < out.len() && tex.starts_with(|c: char| c.is_ascii_alphabetic()) {
        out.push(' ');
    }
    out.push_str(tex);
}

fn part(e: &Element) -> Option<String> {
    let arg = |name: &str| child(e, name).map_or(Some(String::new()), row);
    let braced = |name: &str| arg(name).map(|tex| format!("{{{tex}}}"));
    Some(match e.name.as_str() {
        "m:r" => run(e),
        "m:omath" | "m:e" | "m:box" | "w:ins" | "w:moveto" => row(e)?,
        "m:ssup" => format!("{}^{}", base(e)?, braced("m:sup")?),
        "m:ssub" => format!("{}_{}", base(e)?, braced("m:sub")?),
        "m:ssubsup" => format!("{}_{}^{}", base(e)?, braced("m:sub")?, braced("m:sup")?),
        "m:spre" => format!("{{}}_{}^{}{}", braced("m:sub")?, braced("m:sup")?, braced("m:e")?),
        "m:f" => fraction(e, &braced("m:num")?, &braced("m:den")?),
        "m:rad" => match arg("m:deg")?.trim() {
            "" => format!("\\sqrt{}", braced("m:e")?),
            degree => format!("\\sqrt[{degree}]{}", braced("m:e")?),
        },
        "m:nary" => nary(e)?,
        "m:d" => delimited(e)?,
        "m:func" => {
            let mut name = arg("m:fname")?;
            name.push_str(&braced("m:e")?);
            name
        }
        "m:limlow" | "m:limupp" => limit(e, &arg("m:e")?, &braced("m:lim")?),
        "m:acc" => format!(
            "\\{}{}",
            accent(property(e, "m:chr").unwrap_or("\u{302}"))?,
            braced("m:e")?
        ),
        "m:bar" if property(e, "m:pos") == Some("top") => format!("\\overline{}", braced("m:e")?),
        "m:bar" => format!("\\underline{}", braced("m:e")?),
        "m:groupchr" => match property(e, "m:chr").unwrap_or("\u{23df}") {
            "\u{23df}" => format!("\\underbrace{}", braced("m:e")?),
            "\u{23de}" => format!("\\overbrace{}", braced("m:e")?),
            "\u{2192}" => format!("\\overrightarrow{}", braced("m:e")?),
            "\u{2190}" => format!("\\overleftarrow{}", braced("m:e")?),
            _ => return None,
        },
        "m:phant" if child(e, "m:phantpr").is_some_and(|p| child(p, "m:show").is_some_and(|s| !on(s))) => {
            format!("\\phantom{}", braced("m:e")?)
        }
        "m:phant" => arg("m:e")?,
        "m:borderbox" => format!("\\boxed{}", braced("m:e")?),
        "m:m" => matrix(e)?,
        "m:eqarr" => {
            let rows = children(e, "m:e").map(row).collect::<Option<Vec<_>>>()?;
            format!("\\begin{{aligned}}{}\\end{{aligned}}", rows.join(" \\\\ "))
        }
        // Properties, deleted text, and bookmarks show nothing.
        name if name.ends_with("pr") || (name.starts_with("w:") && name != "w:r") => String::new(),
        _ => return None,
    })
}

/// The value of a property in the element's properties, such as `m:chr` in `m:naryPr`.
fn property<'e>(e: &'e Element, name: &str) -> Option<&'e str> {
    let props = child(e, &format!("{}pr", e.name))?;
    child(props, name).and_then(|p| p.attr("m:val"))
}

/// Whether an on-off property is on. One without a value is on.
fn is_on(e: &Element, name: &str) -> bool {
    child(e, &format!("{}pr", e.name))
        .and_then(|props| child(props, name))
        .is_some_and(on)
}

fn on(property: &Element) -> bool {
    !matches!(property.attr("m:val"), Some("0" | "off" | "false"))
}

/// What a superscript or subscript hangs on. More than one character goes in braces.
fn base(e: &Element) -> Option<String> {
    let tex = child(e, "m:e").map_or(Some(String::new()), row)?;
    Some(if tex.chars().count() == 1 {
        tex
    } else {
        format!("{{{tex}}}")
    })
}

fn fraction(e: &Element, top: &str, bottom: &str) -> String {
    match property(e, "m:type") {
        Some("lin" | "skw") => format!("{top}/{bottom}"),
        Some("noBar") => format!("{{{top} \\atop {bottom}}}"),
        _ => format!("\\frac{top}{bottom}"),
    }
}

/// A sum, product, or integral with its limits.
fn nary(e: &Element) -> Option<String> {
    let sign = property(e, "m:chr").unwrap_or("\u{222b}");
    let mut out = symbols(sign);
    let integral = matches!(sign, "\u{222b}" | "\u{222c}" | "\u{222d}" | "\u{222e}");
    match property(e, "m:limloc") {
        Some("undOvr") if integral => out.push_str("\\limits"),
        Some("subSup") if !integral => out.push_str("\\nolimits"),
        _ => {}
    }
    for (name, hide, mark) in [("m:sub", "m:subhide", '_'), ("m:sup", "m:suphide", '^')] {
        let tex = child(e, name).map_or(Some(String::new()), row)?;
        if !tex.is_empty() && !is_on(e, hide) {
            out.push_str(&format!("{mark}{{{tex}}}"));
        }
    }
    let body = child(e, "m:e").map_or(Some(String::new()), row)?;
    Some(format!("{out}{{{body}}}"))
}

/// Parentheses, brackets, or other marks around one or more parts.
fn delimited(e: &Element) -> Option<String> {
    let side = |name: &str, usual: &'static str| match property(e, name) {
        Some("") => ".".to_owned(),
        Some(mark) => symbols(mark),
        None => usual.to_owned(),
    };
    let parts = children(e, "m:e").map(row).collect::<Option<Vec<_>>>()?;
    let between = property(e, "m:sepchr").map_or_else(|| "|".to_owned(), symbols);
    let (left, right) = (side("m:begchr", "("), side("m:endchr", ")"));
    Some(format!("\\left{left} {} \\right{right}", parts.join(&between)))
}

fn limit(e: &Element, base: &str, lim: &str) -> String {
    let below = e.name == "m:limlow";
    match base.trim().strip_prefix('\\').filter(|name| FUNCTIONS.contains(name)) {
        Some(name) => format!("\\{name}{}{lim}", if below { '_' } else { '^' }),
        None => format!("\\{}{lim}{{{base}}}", if below { "underset" } else { "overset" }),
    }
}

fn matrix(e: &Element) -> Option<String> {
    let rows = children(e, "m:mr")
        .map(|r| Some(children(r, "m:e").map(row).collect::<Option<Vec<_>>>()?.join(" & ")))
        .collect::<Option<Vec<_>>>()?;
    Some(format!("\\begin{{matrix}}{}\\end{{matrix}}", rows.join(" \\\\ ")))
}

fn accent(mark: &str) -> Option<&'static str> {
    Some(match mark {
        "\u{300}" => "grave",
        "\u{301}" => "acute",
        "\u{302}" | "^" => "hat",
        "\u{303}" | "~" => "tilde",
        "\u{304}" | "\u{305}" | "\u{af}" => "overline",
        "\u{306}" => "breve",
        "\u{307}" => "dot",
        "\u{308}" => "ddot",
        "\u{30c}" => "check",
        "\u{20d6}" => "overleftarrow",
        "\u{20d7}" => "vec",
        "\u{20e1}" => "overleftrightarrow",
        _ => return None,
    })
}

/// A run of math: plain text, an upright name, or symbols in a style.
fn run(r: &Element) -> String {
    let text: String = children(r, "m:t")
        .flat_map(|t| &t.children)
        .filter_map(|n| match n {
            Node::Text(text) => Some(text.as_str()),
            Node::Element(_) => None,
        })
        .collect();
    let props = child(r, "m:rpr");
    let setting = |name: &str| props.and_then(|p| child(p, name)).and_then(|p| p.attr("m:val"));
    if text.is_empty() {
        return text;
    }
    if props.and_then(|p| child(p, "m:nor")).is_some() {
        return format!("\\text{{{}}}", plain(&text));
    }
    let name = text.trim();
    if FUNCTIONS.contains(&name) {
        return format!("\\{name}");
    }
    let tex = symbols(&text);
    let command = match (setting("m:scr"), setting("m:sty")) {
        (Some("double-struck"), _) => "mathbb",
        (Some("script"), _) => "mathcal",
        (Some("fraktur"), _) => "mathfrak",
        (_, Some("b")) => "mathbf",
        (_, Some("bi")) => "boldsymbol",
        (_, Some("p")) if name.chars().count() > 1 && name.chars().all(char::is_alphabetic) => "mathrm",
        _ => return tex,
    };
    format!("\\{command}{{{tex}}}")
}

/// Text inside `\text`, with TeX's own characters escaped.
fn plain(text: &str) -> String {
    let mut out = String::new();
    for c in text.chars() {
        match c {
            '{' | '}' | '%' | '&' | '#' | '_' => out.extend(['\\', c]),
            '\\' => out.push_str("\\textbackslash{}"),
            '$' => out.push_str("\\textdollar{}"),
            '^' => out.push_str("\\textasciicircum{}"),
            '~' => out.push_str("\\textasciitilde{}"),
            c if c.is_whitespace() => out.push(' '),
            c => out.push(c),
        }
    }
    out
}

/// Math characters as TeX. In an equation array a bare `&` is where the lines meet, in Word as in TeX.
fn symbols(text: &str) -> String {
    let mut out = String::new();
    for c in text.chars() {
        match symbol(c) {
            Some(tex) => push(&mut out, tex),
            None if c.is_whitespace() => out.push(' '),
            None => push(&mut out, c.encode_utf8(&mut [0; 4])),
        }
    }
    out
}

// checks-disable-next-line modifiability: one table of characters and their TeX names
fn symbol(c: char) -> Option<&'static str> {
    Some(match c {
        '{' => "\\{",
        '}' => "\\}",
        '%' => "\\%",
        '#' => "\\#",
        '_' => "\\_",
        '$' => "\\textdollar ",
        '\\' => "\\backslash",
        '~' => "\\sim",
        '\u{2016}' | '\u{2225}' => "\\|",
        '−' => "-",
        '∗' => "*",
        '′' => "'",
        '″' => "''",
        '°' => "^{\\circ}",
        '\u{2003}' => "\\quad ",
        'α' => "\\alpha",
        'β' => "\\beta",
        'γ' => "\\gamma",
        'δ' => "\\delta",
        'ε' => "\\varepsilon",
        'ϵ' => "\\epsilon",
        'ζ' => "\\zeta",
        'η' => "\\eta",
        'θ' => "\\theta",
        'ϑ' => "\\vartheta",
        'ι' => "\\iota",
        'κ' => "\\kappa",
        'λ' => "\\lambda",
        'μ' => "\\mu",
        'ν' => "\\nu",
        'ξ' => "\\xi",
        'π' => "\\pi",
        'ρ' => "\\rho",
        'ς' => "\\varsigma",
        'σ' => "\\sigma",
        'τ' => "\\tau",
        'υ' => "\\upsilon",
        'φ' => "\\varphi",
        'ϕ' => "\\phi",
        'χ' => "\\chi",
        'ψ' => "\\psi",
        'ω' => "\\omega",
        'Γ' => "\\Gamma",
        'Δ' | '∆' => "\\Delta",
        'Θ' => "\\Theta",
        'Λ' => "\\Lambda",
        'Ξ' => "\\Xi",
        'Π' => "\\Pi",
        'Σ' => "\\Sigma",
        'Υ' => "\\Upsilon",
        'Φ' => "\\Phi",
        'Ψ' => "\\Psi",
        'Ω' => "\\Omega",
        '×' => "\\times",
        '÷' => "\\div",
        '±' => "\\pm",
        '∓' => "\\mp",
        '⋅' | '·' => "\\cdot",
        '∘' => "\\circ",
        '⊕' => "\\oplus",
        '⊗' => "\\otimes",
        '≤' => "\\le",
        '≥' => "\\ge",
        '≠' => "\\ne",
        '≈' => "\\approx",
        '≡' => "\\equiv",
        '∼' => "\\sim",
        '≅' => "\\cong",
        '∝' => "\\propto",
        '≪' => "\\ll",
        '≫' => "\\gg",
        '∞' => "\\infty",
        '∂' => "\\partial",
        '∇' => "\\nabla",
        '∈' => "\\in",
        '∉' => "\\notin",
        '⊂' => "\\subset",
        '⊆' => "\\subseteq",
        '⊃' => "\\supset",
        '⊇' => "\\supseteq",
        '∪' => "\\cup",
        '∩' => "\\cap",
        '∅' => "\\emptyset",
        '∀' => "\\forall",
        '∃' => "\\exists",
        '¬' => "\\neg",
        '∧' => "\\wedge",
        '∨' => "\\vee",
        '→' => "\\to",
        '←' => "\\leftarrow",
        '↔' => "\\leftrightarrow",
        '⇒' => "\\Rightarrow",
        '⇐' => "\\Leftarrow",
        '⇔' => "\\Leftrightarrow",
        '↦' => "\\mapsto",
        '…' => "\\ldots",
        '⋯' => "\\cdots",
        '⋮' => "\\vdots",
        '⋱' => "\\ddots",
        '⊥' => "\\perp",
        '∠' => "\\angle",
        'ℏ' => "\\hbar",
        'ℓ' => "\\ell",
        'ℂ' => "\\mathbb{C}",
        'ℕ' => "\\mathbb{N}",
        'ℚ' => "\\mathbb{Q}",
        'ℝ' => "\\mathbb{R}",
        'ℤ' => "\\mathbb{Z}",
        '⟨' | '〈' => "\\langle",
        '⟩' | '〉' => "\\rangle",
        '⌈' => "\\lceil",
        '⌉' => "\\rceil",
        '⌊' => "\\lfloor",
        '⌋' => "\\rfloor",
        '∑' => "\\sum",
        '∏' => "\\prod",
        '∐' => "\\coprod",
        '∫' => "\\int",
        '∬' => "\\iint",
        '∭' => "\\iiint",
        '∮' => "\\oint",
        '⋃' => "\\bigcup",
        '⋂' => "\\bigcap",
        '⋁' => "\\bigvee",
        '⋀' => "\\bigwedge",
        _ => return None,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::import::xmltree::parse;

    fn r(text: &str) -> String {
        format!("<m:r><m:t>{text}</m:t></m:r>")
    }

    fn tex(inner: &str) -> Option<String> {
        to_tex(&parse(&format!("<m:oMath>{inner}</m:oMath>")))
    }

    #[test]
    fn common_equations_become_tex() {
        let (a, b, x) = (r("a"), r("b"), r("x"));
        let cases = [
            (r("E=m") + &format!("<m:sSup><m:e>{}</m:e><m:sup>{}</m:sup></m:sSup>", r("c"), r("2")), "E=mc^{2}"),
            (format!("<m:f><m:num>{a}</m:num><m:den>{}</m:den></m:f>", r("2b")), "\\frac{a}{2b}"),
            (format!("<m:rad><m:radPr><m:degHide m:val=\"1\"/></m:radPr><m:deg/><m:e>{x}</m:e></m:rad>"), "\\sqrt{x}"),
            (format!("<m:rad><m:deg>{}</m:deg><m:e>{x}</m:e></m:rad>", r("3")), "\\sqrt[3]{x}"),
            (
                format!(
                    "<m:nary><m:naryPr><m:chr m:val=\"∑\"/><m:limLoc m:val=\"undOvr\"/></m:naryPr>\
                     <m:sub>{}</m:sub><m:sup>{}</m:sup><m:e>{x}</m:e></m:nary>",
                    r("i=1"),
                    r("n")
                ),
                "\\sum_{i=1}^{n}{x}",
            ),
            (format!("<m:nary><m:sub>{a}</m:sub><m:sup>{b}</m:sup><m:e>{x}</m:e></m:nary>"), "\\int_{a}^{b}{x}"),
            (format!("<m:d><m:e>{a}</m:e></m:d>"), "\\left( a \\right)"),
            (
                format!(
                    "<m:d><m:dPr><m:begChr m:val=\"{{\"/><m:endChr m:val=\"\"/></m:dPr><m:e><m:eqArr>\
                     <m:e>{a}</m:e><m:e>{b}</m:e></m:eqArr></m:e></m:d>"
                ),
                "\\left\\{ \\begin{aligned}a \\\\ b\\end{aligned} \\right.",
            ),
            (
                format!(
                    "<m:func><m:fName><m:limLow><m:e>{}</m:e><m:lim>{}</m:lim></m:limLow></m:fName><m:e>{x}</m:e></m:func>",
                    r("lim"),
                    r("x→0")
                ),
                "\\lim_{x\\to0}{x}",
            ),
            (
                format!("<m:m><m:mr><m:e>{a}</m:e><m:e>{b}</m:e></m:mr><m:mr><m:e>{b}</m:e><m:e>{a}</m:e></m:mr></m:m>"),
                "\\begin{matrix}a & b \\\\ b & a\\end{matrix}",
            ),
            (format!("<m:acc><m:accPr><m:chr m:val=\"\u{20d7}\"/></m:accPr><m:e>{a}</m:e></m:acc>"), "\\vec{a}"),
            (r("αx≤∞"), "\\alpha x\\le\\infty"),
            (r("α") + &x, "\\alpha x"),
            (
                "<m:r><m:rPr><m:nor/></m:rPr><m:t>if 5% &amp; $3</m:t></m:r>".to_owned(),
                "\\text{if 5\\% \\& \\textdollar{}3}",
            ),
        ];
        for (xml, want) in cases {
            assert_eq!(tex(&xml).as_deref(), Some(want), "{xml}");
        }
    }

    #[test]
    fn an_empty_or_unknown_equation_has_no_tex() {
        assert_eq!(tex(""), None);
        assert_eq!(tex(&format!("{}<m:newThing>{}</m:newThing>", r("x"), r("y"))), None);
    }
}
