import Foundation

/// A command's output as a terminal would show it: its colors and emphasis (SGR) kept as
/// styled runs, every other escape sequence dropped, and a carriage return going back to
/// the start of its line so what follows overwrites it (progress bars and spinners end
/// as their last frame instead of every frame on one line). Like the web app's
/// lib/ansi.ts, which the chat's command output uses there.
public enum Ansi {
  public enum Color: Hashable, Sendable {
    /// 0-15 are the terminal's 16 colors (the app's palette), 16-255 the xterm 256 (`rgb(palette:)`).
    case palette(Int)
    case rgb(UInt8, UInt8, UInt8)
  }

  public struct Style: Hashable, Sendable {
    public var foreground: Color?
    public var background: Color?
    public var bold = false
    public var dim = false
    public var italic = false
    public var underline = false
    public var inverse = false
    public var strikethrough = false
    public init() {}
    public static let plain = Style()
  }

  public struct Run: Hashable, Sendable {
    public var text: String
    public var style: Style
    public init(_ text: String, _ style: Style = .plain) {
      self.text = text
      self.style = style
    }
  }

  /// `text` as runs of one style each, in order (newlines included).
  public static func runs(_ text: String) -> [Run] {
    // Most output has nothing to interpret.
    if !text.unicodeScalars.contains(where: { $0 == "\u{1b}" || $0 == "\r" || $0 == "\u{8}" || $0 == "\u{9b}" }) {
      return text.isEmpty ? [] : [Run(text)]
    }
    var screen = Screen()
    screen.feed(text)
    return screen.runs()
  }

  /// `text` without its escape sequences, carriage returns applied.
  public static func plain(_ text: String) -> String {
    runs(text).map(\.text).joined()
  }

  /// An xterm 256-color index from 16 up, as 0xRRGGBB (the 6x6x6 cube, then 24 grays).
  public static func rgb(palette n: Int) -> UInt32 {
    let cube: [UInt32] = [0, 95, 135, 175, 215, 255]
    let n = min(max(n, 16), 255)
    if n < 232 {
      let i = n - 16
      return cube[i / 36] << 16 | cube[(i / 6) % 6] << 8 | cube[i % 6]
    }
    let g = UInt32(8 + (n - 232) * 10)
    return g << 16 | g << 8 | g
  }

  /// One cell of a line: a character (a Unicode scalar; marks that combine with the one
  /// before take a cell of their own, which only shows when a line is overwritten) and
  /// the index of its style.
  private struct Cell {
    var scalar: Unicode.Scalar
    var style: Int
  }

  /// The lines written so far, the cursor's column in the last one, the style in effect.
  private struct Screen {
    var done: [[Cell]] = []
    var line: [Cell] = []
    var column = 0
    var style = Style()
    /// Styles in use, so a cell holds a small index.
    var styles: [Style] = [Style()]
    var styleIndex: [Style: Int] = [Style(): 0]

    mutating func feed(_ text: String) {
      let s = Array(text.unicodeScalars)
      var i = 0
      while i < s.count {
        let c = s[i]
        switch c {
        case "\n":
          newline()
          i += 1
        case "\r":
          // \r\n is a newline; a \r alone goes back to the start of the line.
          if i + 1 < s.count, s[i + 1] == "\n" {
            newline()
            i += 2
          } else {
            column = 0
            i += 1
          }
        case "\u{8}":
          column = max(0, column - 1)
          i += 1
        case "\t":
          put(c)
          i += 1
        case "\u{1b}":
          i = escape(s, i + 1)
        case "\u{9b}":
          i = csi(s, i + 1)
        default:
          // Other control characters (a bell, a NUL) print nothing.
          if c.value < 0x20 || c.value == 0x7f || (0x80..<0xa0).contains(c.value) {
            i += 1
          } else {
            put(c)
            i += 1
          }
        }
      }
    }

    mutating func newline() {
      done.append(line)
      line = []
      column = 0
    }

    mutating func put(_ c: Unicode.Scalar) {
      let cell = Cell(scalar: c, style: index(style))
      if column < line.count {
        line[column] = cell
      } else {
        while line.count < column { line.append(Cell(scalar: " ", style: 0)) }
        line.append(cell)
      }
      column += 1
    }

    mutating func index(_ s: Style) -> Int {
      if let i = styleIndex[s] { return i }
      styles.append(s)
      styleIndex[s] = styles.count - 1
      return styles.count - 1
    }

    /// After ESC at `i`: the sequence it starts, interpreted or skipped. Returns where the text goes on.
    mutating func escape(_ s: [Unicode.Scalar], _ i: Int) -> Int {
      guard i < s.count else { return i }
      switch s[i] {
      case "[": return csi(s, i + 1)
      // OSC (a title, a hyperlink's target), and the string commands: up to BEL or ST (ESC \).
      case "]", "P", "X", "^", "_":
        var j = i + 1
        while j < s.count {
          if s[j] == "\u{7}" { return j + 1 }
          if s[j] == "\u{1b}" { return j + 1 < s.count && s[j + 1] == "\\" ? j + 2 : j + 1 }
          j += 1
        }
        return j
      default:
        // ESC ( B and the like: intermediates, then one final character.
        var j = i
        while j < s.count, (0x20...0x2f).contains(s[j].value) { j += 1 }
        return min(j + 1, s.count)
      }
    }

    /// A control sequence after its introducer at `i`: parameters, intermediates, final.
    mutating func csi(_ s: [Unicode.Scalar], _ i: Int) -> Int {
      var j = i
      var params = ""
      while j < s.count, (0x30...0x3f).contains(s[j].value) {
        params.unicodeScalars.append(s[j])
        j += 1
      }
      while j < s.count, (0x20...0x2f).contains(s[j].value) { j += 1 }
      guard j < s.count, (0x40...0x7e).contains(s[j].value) else { return j }
      let final = s[j]
      // Private sequences (ESC [ ? 25 l: show the cursor) change nothing that is shown here.
      if params.hasPrefix("?") || params.hasPrefix(">") || params.hasPrefix("<") || params.hasPrefix("=") {
        return j + 1
      }
      switch final {
      case "m": sgr(params)
      case "K":
        // Erase in line: to its end (0), to the cursor (1), all of it (2).
        switch Int(params) ?? 0 {
        case 0: if column < line.count { line.removeSubrange(column...) }
        case 1:
          for k in 0..<min(column + 1, line.count) { line[k] = Cell(scalar: " ", style: 0) }
        default: line = []
        }
      case "G":
        // To a column of this line (1 is the first).
        column = max(0, (Int(params) ?? 1) - 1)
      default: break
      }
      return j + 1
    }

    mutating func sgr(_ params: String) {
      // `;` separates attributes; `:` the parts of one (38:2::255:0:0).
      let groups = params.split(separator: ";", omittingEmptySubsequences: false).map { g in
        g.split(separator: ":", omittingEmptySubsequences: false).map { Int($0) }
      }
      var k = 0
      while k < groups.count {
        let g = groups[k]
        let p = g.first.flatMap { $0 } ?? 0
        switch p {
        case 0: style = Style()
        case 1: style.bold = true
        case 2: style.dim = true
        case 3: style.italic = true
        case 4: style.underline = true
        case 7: style.inverse = true
        case 9: style.strikethrough = true
        case 21, 22:
          style.bold = false
          style.dim = false
        case 23: style.italic = false
        case 24: style.underline = false
        case 27: style.inverse = false
        case 29: style.strikethrough = false
        case 30...37: style.foreground = .palette(p - 30)
        case 39: style.foreground = nil
        case 40...47: style.background = .palette(p - 40)
        case 49: style.background = nil
        case 90...97: style.foreground = .palette(p - 90 + 8)
        case 100...107: style.background = .palette(p - 100 + 8)
        case 38, 48:
          var color: Color?
          if g.count > 1 {
            // The colon form, all in this group: 38:5:n, 38:2:r:g:b or 38:2:<space>:r:g:b.
            let rest = Array(g.dropFirst(2))
            if g[1] == 5, let n = rest.first.flatMap({ $0 }) {
              color = Self.color(n)
            } else if g[1] == 2 {
              let rgb = rest.count >= 4 ? Array(rest.suffix(3)) : rest
              color = Self.rgb(rgb.count > 0 ? rgb[0] : 0, rgb.count > 1 ? rgb[1] : 0, rgb.count > 2 ? rgb[2] : 0)
            }
          } else {
            // The semicolon form: the parts are the next attributes.
            let next = { (o: Int) -> Int? in k + o < groups.count ? groups[k + o].first.flatMap { $0 } : nil }
            if next(1) == 5 {
              if let n = next(2) { color = Self.color(n) }
              k += 2
            } else if next(1) == 2 {
              color = Self.rgb(next(2), next(3), next(4))
              k += 4
            }
          }
          if let color {
            if p == 38 { style.foreground = color } else { style.background = color }
          }
        default: break
        }
        k += 1
      }
    }

    static func color(_ n: Int) -> Color? { (0...255).contains(n) ? .palette(n) : nil }

    static func rgb(_ r: Int?, _ g: Int?, _ b: Int?) -> Color {
      let c = { (v: Int?) in UInt8(clamping: v ?? 0) }
      return .rgb(c(r), c(g), c(b))
    }

    /// The lines as runs: cells of one style together, the newlines between lines unstyled.
    func runs() -> [Run] {
      var out: [Run] = []
      var text = String.UnicodeScalarView()
      var current = 0
      func flush() {
        if !text.isEmpty { out.append(Run(String(text), styles[current])) }
        text = String.UnicodeScalarView()
      }
      func add(_ c: Unicode.Scalar, _ st: Int) {
        if st != current {
          flush()
          current = st
        }
        text.append(c)
      }
      for (n, l) in (done + [line]).enumerated() {
        if n > 0 { add("\n", 0) }
        for cell in l { add(cell.scalar, cell.style) }
      }
      flush()
      return out
    }
  }
}
