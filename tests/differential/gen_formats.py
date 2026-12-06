# SPDX-License-Identifier: MIT OR Apache-2.0
# Random (value, number format code) pairs for the format renderer differential test.
# Each output line: <value hex> <TAB> <code hex>; the value is N<f64 bits>, S<utf-8 hex>, T, F, E<text> or B.
import random, struct, sys
random.seed(int(sys.argv[2]))
REAL = ["General", "0", "0.00", "#,##0", "#,##0.00", "0%", "0.00%", "0.00E+00", "##0.0E+0", "# ?/?", "# ??/??", "?/8",
        "# ?/16", "0 ?/4", "yyyy-mm-dd", "m/d/yyyy", "d-mmm-yy", "d-mmm", "mmm-yy", "h:mm AM/PM", "h:mm:ss AM/PM", "h:mm",
        "h:mm:ss", "m/d/yyyy h:mm", "mm:ss", "[h]:mm:ss", "mm:ss.0", "@", "\"$\"#,##0.00", "$#,##0_);($#,##0)",
        "$#,##0.00_);[Red]($#,##0.00)", "_(* #,##0_);_(* (#,##0);_(* \"-\"_);_(@_)",
        "_(\"$\"* #,##0.00_);_(\"$\"* \\(#,##0.00\\);_(\"$\"* \"-\"??_);_(@_)", "[$€-407] #,##0.00", "0.0,,\"M\"",
        "#,##0,\"K\"", "[<=9999999]###-####;(###) ###-####", "00000", "000-00-0000", "[>=100][Red]0;[<0][Blue]0;0",
        "dddd, mmmm d, yyyy", "[$-409]h:mm:ss AM/PM", "yyyy\"年\"m\"月\"d\"日\"", "0.000;-0.000;\"zero\";\"text:\"@",
        ";;;", "0;-0;;@", "#.##", ".00", "#,###.##", "0.0#", "?.??", "#\" items\"", "\\N\\o\\. 0", "[Color10]0.0",
        "[h]", "[m]", "[s].00", "e", "bbbb-mm-dd", "General\" units\"", "0.0E-0", "#E+#", "##0.00E+00", "0/0", "*-0",
        "0*x", "A/P h", "am/pm", "hh:mm:ss.000", "yy", "mmmmm", "d", "ddd", "0,", "0,,", "#,", "0.00,", "0%%", "%0"]
PIECES = ["0", "#", "?", ".", ",", "%", "E+", "E-", "00", "##", "/", " ", "-", "(", ")", "\"x\"", "\\a", "_)", "*.",
          "y", "yy", "yyyy", "m", "mm", "mmm", "mmmm", "d", "dd", "dddd", "h", "hh", "s", "ss", ":", "AM/PM", "A/P",
          "[h]", "[mm]", "[Red]", "[Color3]", "[<10]", "[>=0]", "[=1]", "[$£-809]", "@", "General", "e", "b", "1", "6",
          "\"abc\"", ";", "$", "+", "€", ".0", ".00"]
def code():
    r = random.random()
    if r < 0.4: return random.choice(REAL)
    if r < 0.55: return ";".join(random.choice(REAL) for _ in range(random.randint(2, 4)))
    return "".join(random.choice(PIECES) for _ in range(random.randint(1, 8)))
def hexs(s): return s.encode().hex()
def value():
    r = random.random()
    if r < 0.08: return "S" + hexs(random.choice(["", "abc", "Text 1", "€x", "  ", "12"]))
    if r < 0.1: return random.choice(["T", "F", "B", "E#N/A", "E#DIV/0!"])
    if r < 0.3: x = random.choice([0.0, -0.0, 1.0, -1.0, 0.5, 1.25, -2.75, 1234.5678, -1234.5678, 0.001, 12345678.9, 1e15,
                                   123456789012.0, 1e-10, 99999.995, 0.995, 9.995, 2.5, 3.5, 60.0, 61.0, 45000.75, 45000.999994,
                                   2958465.999, 2958466.0, 0.00069, 1.5e300, 7.75786e11, 1/3, 2/3, 1e21, -1e-5])
    elif r < 0.55: x = random.uniform(-1e6, 1e6) * random.choice([1, 1e-3, 1e-6, 1e3])
    elif r < 0.75: x = round(random.uniform(0, 80000), random.choice([0, 1, 3, 5, 8]))
    else: x = random.choice([1, -1]) * 10 ** random.uniform(-12, 18)
    return "N" + struct.pack(">d", x).hex()
for _ in range(int(sys.argv[1])):
    print(value() + "\t" + hexs(code()))
