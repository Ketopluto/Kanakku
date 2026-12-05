# SPDX-License-Identifier: MIT OR Apache-2.0
# The grid of inputs, typed into Sheet1 (rows 1..12, columns A..F) and Sheet2!A1:B3.
import json
grid = [
 ["1", "2.5", "-3", "apple", "TRUE", "#N/A"],
 ["10", "0", "1,234.5", "Banana", "FALSE", ""],
 ["'5", "50%", "$7", "cherry", "x", "2024-02-20"],
 ["3/4/2024", "12:30", "1e3", "Apple", "", "#DIV/0!"],
 ["", "", "", "", "", ""],
 ["4", "4", "4", "a*b", "?", "~"],
 ["0.1", "0.2", "0.3", "1.5", "2.5", "-2.5"],
 ["100", "200", "300", "400", "500", "600"],
 ["x", "y", "z", "X", "Y", "Z"],
 ["7", "true", "8", "#VALUE!", "9", " "],
 ["123456789012345", "1E-10", "-0", "1 1/2", "Feb 20, 2024", "(12)"],
 ["2", "4", "6", "8", "10", "12"],
]
sheet2 = [["5", "five"], ["6", "six"], ["7", "seven"]]
print(json.dumps({"sheet1": grid, "sheet2": sheet2}))
