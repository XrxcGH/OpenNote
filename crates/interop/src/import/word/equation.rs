//! Turning Word's equations (Office Math, ECMA-376 Part 1, 22.1) into the TeX that OpenNote's math is written in.

use super::styles::{child, children};
use crate::doc::{push_text, Inline, Marks};
use crate::import::xmltree::{Element, Node};
use crate::import::zipxml::ElementExt;

/// Names that TeX sets upright with a command of their own.
const FUNCTIONS: [&str; 32] = [
    "arccos", "arcsin", "arctan", "arg", "cos", "cosh", "cot", "coth", "csc", "deg", "det", "dim", "exp", "gcd", "hom",
    "inf", "ker", "lg", "lim", "liminf", "limsup", "ln", "log", "max", "min", "Pr", "sec", "sin", "sinh", "sup", "tan",
    "tanh",
];

/// The delimiters that KaTeX takes after `\left` and `\right`.
const DELIMITERS: &[&str] = &[
    ".",
    "(",
    ")",
    "[",
    "]",
    "<",
    ">",
    "/",
    "|",
    "\\{",
    "\\}",
    "\\|",
    "\\langle",
    "\\rangle",
    "\\lceil",
    "\\rceil",
    "\\lfloor",
    "\\rfloor",
    "\\backslash",
    "\u{27ee}",
    "\u{27ef}",
    "\u{23b0}",
    "\u{23b1}",
];

/// The TeX of a `m:oMath`. `None` when it is empty or holds something that has no TeX here, so that the caller can
/// report it instead of bringing in half of it. Tracked changes inside it are accepted, or rejected when `reject`
/// is set; the TeX is empty when that takes out all of it.
pub(in crate::import) fn to_tex(math: &Element, reject: bool) -> Option<String> {
    let changed = has_tracked_changes(math);
    let settled;
    let math = if changed {
        settled = settle(math, reject);
        &settled
    } else {
        math
    };
    let tex = row(math)?;
    let tex = tex.trim();
    (changed || !tex.is_empty()).then(|| tex.to_owned())
}

/// Adds an equation to a line. A space keeps it apart from an equation right before it, so two don't run into one.
pub(in crate::import) fn push_math(out: &mut Vec<Inline>, tex: &str, marks: &Marks) {
    if matches!(out.last(), Some(Inline::Text { marks, .. }) if marks.math) {
        let plain = Marks {
            math: false,
            ..marks.clone()
        };
        push_text(out, " ", &plain);
    }
    push_text(out, tex, marks);
}

/// Whether the equation holds tracked insertions, deletions, or moves.
pub(super) fn has_tracked_changes(e: &Element) -> bool {
    e.kids().any(|c| {
        matches!(c.name.as_str(), "w:ins" | "w:del" | "w:moveto" | "w:movefrom")
            || !c.name.ends_with("pr") && has_tracked_changes(c)
    })
}

/// The equation with its tracked changes accepted or rejected.
fn settle(e: &Element, reject: bool) -> Element {
    let mut kept = Vec::new();
    for node in &e.children {
        match node {
            Node::Element(c) if !c.name.ends_with("pr") => {
                let inner = settle(c, reject);
                match c.name.as_str() {
                    "w:ins" | "w:moveto" if reject => {}
                    "w:del" | "w:movefrom" if !reject => {}
                    "w:ins" | "w:del" | "w:moveto" | "w:movefrom" => kept.extend(inner.children),
                    _ => kept.push(Node::Element(inner)),
                }
            }
            other => kept.push(other.clone()),
        }
    }
    Element {
        name: e.name.clone(),
        attrs: e.attrs.clone(),
        children: kept,
    }
}

/// How many runs of an equation are hidden text (`w:vanish`).
pub(super) fn hidden_runs(e: &Element) -> usize {
    if e.name == "m:r" {
        let vanish = child(e, "w:rpr").and_then(|p| child(p, "w:vanish"));
        return usize::from(vanish.is_some_and(on));
    }
    e.kids().map(hidden_runs).sum()
}

/// The parts of an argument or an equation, one after the other.
fn row(parent: &Element) -> Option<String> {
    row_of(parent, false)
}

/// As [`row`]. In a line of an equation array (`aligned`), a `&` in a run is where the lines meet.
fn row_of(parent: &Element, aligned: bool) -> Option<String> {
    let (mut out, mut command) = (String::new(), false);
    for node in &parent.children {
        if let Node::Element(e) = node {
            push(&mut out, &mut command, &part(e, aligned)?);
        }
    }
    Some(out)
}

/// Adds TeX after other TeX. A command such as `\alpha` needs a space before a letter. A prime or another
/// superscript after a group needs an empty group, or TeX sees two superscripts. `command` says whether the piece
/// before ended in a command. With it, the text so far is not read again for each piece.
fn push(out: &mut String, command: &mut bool, tex: &str) {
    if tex.is_empty() {
        return;
    }
    if *command && tex.starts_with(|c: char| c.is_ascii_alphabetic()) {
        out.push(' ');
    } else if tex.starts_with(['\'', '^']) && out.ends_with('}') {
        out.push_str("{}");
    }
    out.push_str(tex);
    let word = tex.trim_end_matches(|c: char| c.is_ascii_alphabetic());
    *command = word.len() < tex.len() && word.ends_with('\\');
}

/// Marks that show nothing: bookmarks, proofing, comments, permissions, and where moved text was.
fn is_mark(name: &str) -> bool {
    name.ends_with("rangestart")
        || name.ends_with("rangeend")
        || matches!(
            name,
            "w:bookmarkstart" | "w:bookmarkend" | "w:prooferr" | "w:commentreference" | "w:permstart" | "w:permend"
        )
}

fn part(e: &Element, aligned: bool) -> Option<String> {
    let arg = |name: &str| child(e, name).map_or(Some(String::new()), row);
    let braced = |name: &str| arg(name).map(|tex| format!("{{{tex}}}"));
    Some(match e.name.as_str() {
        "m:r" => run(e, aligned)?,
        "m:omath" | "m:e" | "m:box" => row_of(e, aligned)?,
        "w:sdt" | "w:sdtcontent" | "w:smarttag" | "w:hyperlink" | "w:customxml" => row_of(e, aligned)?,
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
            let rows = children(e, "m:e")
                .map(|line| row_of(line, true))
                .collect::<Option<Vec<_>>>()?;
            format!("\\begin{{aligned}}{}\\end{{aligned}}", rows.join(" \\\\ "))
        }
        name if name.ends_with("pr") || is_mark(name) => String::new(),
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
    let side = |name: &str, usual: &'static str| {
        let mark = match property(e, name) {
            Some("") => ".".to_owned(),
            Some(mark) => symbols(mark),
            None => usual.to_owned(),
        };
        DELIMITERS.contains(&mark.as_str()).then_some(mark)
    };
    let parts = children(e, "m:e").map(row).collect::<Option<Vec<_>>>()?;
    let between = property(e, "m:sepchr").map_or_else(|| "|".to_owned(), symbols);
    let (left, right) = (side("m:begchr", "(")?, side("m:endchr", ")")?);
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
/// `None` when the run holds something that has no TeX, such as a line break.
fn run(r: &Element, aligned: bool) -> Option<String> {
    let mut text = String::new();
    for e in r.kids() {
        match e.name.as_str() {
            "m:t" | "w:t" | "w:deltext" => text.extend(e.children.iter().filter_map(|n| match n {
                Node::Text(text) => Some(text.as_str()),
                Node::Element(_) => None,
            })),
            "w:sym" => text.push(super::symbol::character(e)?),
            "w:tab" => text.push(' '),
            "w:nobreakhyphen" => text.push('-'),
            "w:softhyphen" | "w:lastrenderedpagebreak" => {}
            name if name.ends_with("pr") || is_mark(name) => {}
            _ => return None,
        }
    }
    let props = child(r, "m:rpr");
    let setting = |name: &str| props.and_then(|p| child(p, name)).and_then(|p| p.attr("m:val"));
    if text.is_empty() {
        return Some(text);
    }
    if props.and_then(|p| child(p, "m:nor")).is_some() {
        return Some(format!("\\text{{{}}}", plain(&text)));
    }
    let name = text.trim();
    if FUNCTIONS.contains(&name) {
        return Some(format!("\\{name}"));
    }
    let command = match (setting("m:scr"), setting("m:sty")) {
        (Some("double-struck"), _) => Some("mathbb"),
        (Some("script"), _) => Some("mathcal"),
        (Some("fraktur"), _) => Some("mathfrak"),
        (_, Some("b")) => Some("mathbf"),
        (_, Some("bi")) => Some("boldsymbol"),
        (_, Some("p")) if name.chars().count() > 1 && name.chars().all(char::is_alphabetic) => Some("mathrm"),
        _ => None,
    };
    let styled = |text: &str| {
        let tex = symbols(text);
        match command {
            Some(command) if !tex.is_empty() => format!("\\{command}{{{tex}}}"),
            _ => tex,
        }
    };
    // An alignment point stays outside the style's braces.
    Some(if aligned {
        text.split('&').map(styled).collect::<Vec<_>>().join("&")
    } else {
        styled(&text)
    })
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

/// Math characters as TeX.
fn symbols(text: &str) -> String {
    let (mut out, mut command) = (String::new(), false);
    for c in text.chars() {
        match symbol(c) {
            Some(tex) => push(&mut out, &mut command, tex),
            None if c.is_whitespace() => push(&mut out, &mut command, " "),
            None => push(&mut out, &mut command, c.encode_utf8(&mut [0; 4])),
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
        '$' => "\\text{\\textdollar}",
        '&' => "\\&",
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
        to_tex(&parse(&format!("<m:oMath>{inner}</m:oMath>")), false)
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
    fn equations_are_written_so_that_katex_takes_them() {
        let bold = |text: &str| format!("<m:r><m:rPr><m:sty m:val=\"b\"/></m:rPr><m:t>{text}</m:t></m:r>");
        let squared = format!("<m:sSup><m:e>{}</m:e><m:sup>{}</m:sup></m:sSup>", r("x"), r("2"));
        let cases = [
            (r("$5"), "\\text{\\textdollar}5"),
            (bold("$"), "\\mathbf{\\text{\\textdollar}}"),
            (r("R&amp;D"), "R\\&D"),
            (
                format!("<m:eqArr><m:e>{}{}</m:e></m:eqArr>", r("a"), bold("&amp;=b")),
                "\\begin{aligned}a&\\mathbf{=b}\\end{aligned}",
            ),
            (squared.clone() + &r("′"), "x^{2}{}'"),
            (squared + &r("°"), "x^{2}{}^{\\circ}"),
        ];
        for (xml, want) in cases {
            assert_eq!(tex(&xml).as_deref(), Some(want), "{xml}");
        }
        let odd = format!("<m:d><m:dPr><m:begChr m:val=\"⟦\"/></m:dPr><m:e>{}</m:e></m:d>", r("a"));
        assert_eq!(tex(&odd), None);
    }

    #[test]
    fn a_very_long_run_of_letters_does_not_take_forever() {
        let long = "a".repeat(1_000_000);
        assert_eq!(tex(&r(&long)), Some(long));
    }

    #[test]
    fn word_markup_in_an_equation_is_read_or_the_equation_is_left_out() {
        let x = r("x");
        let read = [
            format!("<w:sdt><w:sdtPr/><w:sdtContent>{x}</w:sdtContent></w:sdt>"),
            format!("<w:hyperlink><w:smartTag>{x}</w:smartTag></w:hyperlink>"),
            format!("<w:bookmarkStart/><w:proofErr/>{x}<w:bookmarkEnd/>"),
        ];
        for xml in read {
            assert_eq!(tex(&xml).as_deref(), Some("x"), "{xml}");
        }
        let symbol = "<m:r><w:sym w:font=\"Symbol\" w:char=\"F061\"/></m:r>";
        assert_eq!(tex(symbol).as_deref(), Some("\\alpha"));
        assert_eq!(tex(&format!("{x}<m:r><w:br/></m:r>")), None);
        assert_eq!(tex(&format!("{x}<w:fldSimple>{x}</w:fldSimple>")), None);
    }

    #[test]
    fn an_empty_or_unknown_equation_has_no_tex() {
        assert_eq!(tex(""), None);
        assert_eq!(tex(&format!("{}<m:newThing>{}</m:newThing>", r("x"), r("y"))), None);
    }
}
