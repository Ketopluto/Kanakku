# SPDX-License-Identifier: MIT OR Apache-2.0
# The grid of inputs, typed into Sheet1 (rows 1..12, columns A..F) and Sheet2!A1:B3. Row 5 holds a SUBTOTAL
# formula (E5) that SUBTOTAL/AGGREGATE skip, and a plain one (F5).
import json
grid = [
 ["1", "2.5", "-3", "apple", "TRUE", "#N/A"],
 ["10", "0", "1,234.5", "Banana", "FALSE", ""],
 ["'5", "50%", "$7", "cherry", "x", "2024-02-20"],
 ["3/4/2024", "12:30", "1e3", "Apple", "", "#DIV/0!"],
 ["", "", "", "", "=SUBTOTAL(9,A1:A2)", "=SUM(A12:B12)"],
 ["4", "4", "4", "a*b", "?", "~"],
 ["0.1", "0.2", "0.3", "1.5", "2.5", "-2.5"],
 ["100", "200", "300", "400", "500", "600"],
 ["x", "y", "z", "X", "Y", "Z"],
 ["7", "true", "8", "#VALUE!", "9", " "],
 ["123456789012345", "1E-10", "-0", "1 1/2", "Feb 20, 2024", "(12)"],
 ["2", "4", "6", "8", "10", "12"],
]
# Sheet2: A1:B3 small lookups; C1:E7 a database; C9:F11 its criteria (F10 is a computed criterion)
sheet2 = [
 ["5", "five", "Name", "Age", "Score", ""],
 ["6", "six", "Dave", "30", "88", ""],
 ["7", "seven", "David", "45", "92", ""],
 ["", "", "anna", "28", "#N/A", ""],
 ["", "", "Bob", "30", "75", ""],
 ["", "", "dave", "", "60", ""],
 ["", "", "Eve", "52", "x", ""],
 ["", "", "", "", "", ""],
 ["", "", "Name", "Age", "Score", ""],
 ["", "", "Dav", ">29", "", "=E2>80"],
 ["", "", "", "<30", ">=60", ""],
]
# row 7 (index 6) hidden by hand, row 10 (index 9) hidden by a filter (SUBTOTAL 1xx and AGGREGATE skip them)
print(json.dumps({"sheet1": grid, "sheet2": sheet2, "hidden": [6], "filtered": [9]}))
