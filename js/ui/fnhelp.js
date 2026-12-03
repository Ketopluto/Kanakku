/* Function help: category, argument signature and description (used by autocomplete & Insert Function). */
(function (OX) {
  'use strict';
  const T = `
SUM|Math & Trig|number1, [number2], ...|Adds all the numbers in a range of cells.
SUMIF|Math & Trig|range, criteria, [sum_range]|Adds the cells specified by a given condition or criteria.
SUMIFS|Math & Trig|sum_range, criteria_range1, criteria1, ...|Adds the cells specified by a set of conditions.
SUMPRODUCT|Math & Trig|array1, [array2], ...|Returns the sum of the products of corresponding ranges or arrays.
SUMSQ|Math & Trig|number1, [number2], ...|Returns the sum of the squares of the arguments.
PRODUCT|Math & Trig|number1, [number2], ...|Multiplies all the numbers given as arguments.
ABS|Math & Trig|number|Returns the absolute value of a number.
ROUND|Math & Trig|number, num_digits|Rounds a number to a specified number of digits.
ROUNDUP|Math & Trig|number, num_digits|Rounds a number up, away from zero.
ROUNDDOWN|Math & Trig|number, num_digits|Rounds a number down, toward zero.
MROUND|Math & Trig|number, multiple|Returns a number rounded to the desired multiple.
CEILING|Math & Trig|number, significance|Rounds a number up to the nearest multiple of significance.
CEILING.MATH|Math & Trig|number, [significance], [mode]|Rounds a number up to the nearest integer or multiple of significance.
FLOOR|Math & Trig|number, significance|Rounds a number down toward zero to the nearest multiple of significance.
FLOOR.MATH|Math & Trig|number, [significance], [mode]|Rounds a number down to the nearest integer or multiple of significance.
INT|Math & Trig|number|Rounds a number down to the nearest integer.
TRUNC|Math & Trig|number, [num_digits]|Truncates a number to an integer.
MOD|Math & Trig|number, divisor|Returns the remainder after a number is divided by a divisor.
QUOTIENT|Math & Trig|numerator, denominator|Returns the integer portion of a division.
POWER|Math & Trig|number, power|Returns the result of a number raised to a power.
SQRT|Math & Trig|number|Returns a positive square root.
EXP|Math & Trig|number|Returns e raised to the power of a given number.
LN|Math & Trig|number|Returns the natural logarithm of a number.
LOG|Math & Trig|number, [base]|Returns the logarithm of a number to the base you specify.
LOG10|Math & Trig|number|Returns the base-10 logarithm of a number.
PI|Math & Trig||Returns the value of pi.
RAND|Math & Trig||Returns a random number between 0 and 1.
RANDBETWEEN|Math & Trig|bottom, top|Returns a random integer between the numbers you specify.
SIGN|Math & Trig|number|Returns the sign of a number.
FACT|Math & Trig|number|Returns the factorial of a number.
COMBIN|Math & Trig|number, number_chosen|Returns the number of combinations for a given number of items.
PERMUT|Math & Trig|number, number_chosen|Returns the number of permutations for a given number of objects.
GCD|Math & Trig|number1, [number2], ...|Returns the greatest common divisor.
LCM|Math & Trig|number1, [number2], ...|Returns the least common multiple.
EVEN|Math & Trig|number|Rounds a number up to the nearest even integer.
ODD|Math & Trig|number|Rounds a number up to the nearest odd integer.
SIN|Math & Trig|number|Returns the sine of an angle (radians).
COS|Math & Trig|number|Returns the cosine of an angle (radians).
TAN|Math & Trig|number|Returns the tangent of an angle (radians).
ASIN|Math & Trig|number|Returns the arcsine of a number.
ACOS|Math & Trig|number|Returns the arccosine of a number.
ATAN|Math & Trig|number|Returns the arctangent of a number.
ATAN2|Math & Trig|x_num, y_num|Returns the arctangent from x- and y-coordinates.
DEGREES|Math & Trig|angle|Converts radians to degrees.
RADIANS|Math & Trig|angle|Converts degrees to radians.
ROMAN|Math & Trig|number, [form]|Converts an arabic numeral to roman, as text.
ARABIC|Math & Trig|text|Converts a Roman numeral to an Arabic numeral.
BASE|Math & Trig|number, radix, [min_length]|Converts a number into a text representation with the given radix.
DECIMAL|Math & Trig|text, radix|Converts a text representation of a number in a given base into a decimal number.
SUBTOTAL|Math & Trig|function_num, ref1, [ref2], ...|Returns a subtotal in a list, ignoring other subtotals (and hidden rows for 101-111).
AGGREGATE|Math & Trig|function_num, options, ref1, ...|Returns an aggregate, with options to ignore hidden rows and errors.
MMULT|Math & Trig|array1, array2|Returns the matrix product of two arrays.
MDETERM|Math & Trig|array|Returns the matrix determinant of an array.
MINVERSE|Math & Trig|array|Returns the inverse matrix.
SEQUENCE|Math & Trig|rows, [columns], [start], [step]|Generates a list of sequential numbers in an array.
RANDARRAY|Math & Trig|[rows], [columns], [min], [max], [integer]|Returns an array of random numbers.
AVERAGE|Statistical|number1, [number2], ...|Returns the average (arithmetic mean) of its arguments.
AVERAGEA|Statistical|value1, [value2], ...|Average including text and logical values.
AVERAGEIF|Statistical|range, criteria, [average_range]|Averages the cells that meet a given condition.
AVERAGEIFS|Statistical|average_range, criteria_range1, criteria1, ...|Averages the cells that meet multiple criteria.
COUNT|Statistical|value1, [value2], ...|Counts the number of cells that contain numbers.
COUNTA|Statistical|value1, [value2], ...|Counts the number of cells that are not empty.
COUNTBLANK|Statistical|range|Counts the number of empty cells in a range.
COUNTIF|Statistical|range, criteria|Counts the cells within a range that meet the given condition.
COUNTIFS|Statistical|criteria_range1, criteria1, ...|Counts the cells that meet multiple criteria.
MAX|Statistical|number1, [number2], ...|Returns the largest value in a set of values.
MIN|Statistical|number1, [number2], ...|Returns the smallest value in a set of values.
MAXIFS|Statistical|max_range, criteria_range1, criteria1, ...|Returns the maximum among cells that meet the criteria.
MINIFS|Statistical|min_range, criteria_range1, criteria1, ...|Returns the minimum among cells that meet the criteria.
MEDIAN|Statistical|number1, [number2], ...|Returns the median of the given numbers.
MODE.SNGL|Statistical|number1, [number2], ...|Returns the most frequently occurring value.
LARGE|Statistical|array, k|Returns the k-th largest value in a data set.
SMALL|Statistical|array, k|Returns the k-th smallest value in a data set.
RANK.EQ|Statistical|number, ref, [order]|Returns the rank of a number in a list of numbers.
RANK|Statistical|number, ref, [order]|Returns the rank of a number in a list of numbers.
PERCENTILE.INC|Statistical|array, k|Returns the k-th percentile of values in a range.
QUARTILE.INC|Statistical|array, quart|Returns the quartile of a data set.
STDEV.S|Statistical|number1, [number2], ...|Estimates standard deviation based on a sample.
STDEV.P|Statistical|number1, [number2], ...|Calculates standard deviation based on the entire population.
STDEV|Statistical|number1, [number2], ...|Estimates standard deviation based on a sample.
VAR.S|Statistical|number1, [number2], ...|Estimates variance based on a sample.
VAR.P|Statistical|number1, [number2], ...|Calculates variance based on the entire population.
CORREL|Statistical|array1, array2|Returns the correlation coefficient between two data sets.
SLOPE|Statistical|known_y's, known_x's|Returns the slope of the linear regression line.
INTERCEPT|Statistical|known_y's, known_x's|Returns the intercept of the linear regression line.
RSQ|Statistical|known_y's, known_x's|Returns the square of the Pearson correlation coefficient.
FORECAST.LINEAR|Statistical|x, known_y's, known_x's|Predicts a future value along a linear trend.
FORECAST|Statistical|x, known_y's, known_x's|Predicts a future value along a linear trend.
TREND|Statistical|known_y's, [known_x's], [new_x's], [const]|Returns values along a linear trend.
GROWTH|Statistical|known_y's, [known_x's], [new_x's], [const]|Returns values along an exponential trend.
LINEST|Statistical|known_y's, [known_x's], [const], [stats]|Returns statistics for a straight-line fit.
GEOMEAN|Statistical|number1, [number2], ...|Returns the geometric mean.
HARMEAN|Statistical|number1, [number2], ...|Returns the harmonic mean.
FREQUENCY|Statistical|data_array, bins_array|Returns a frequency distribution as a vertical array.
NORM.DIST|Statistical|x, mean, standard_dev, cumulative|Returns the normal distribution.
NORM.INV|Statistical|probability, mean, standard_dev|Returns the inverse of the normal cumulative distribution.
NORM.S.DIST|Statistical|z, cumulative|Returns the standard normal distribution.
NORM.S.INV|Statistical|probability|Returns the inverse of the standard normal cumulative distribution.
BINOM.DIST|Statistical|number_s, trials, probability_s, cumulative|Returns the binomial distribution probability.
POISSON.DIST|Statistical|x, mean, cumulative|Returns the Poisson distribution.
T.DIST|Statistical|x, deg_freedom, cumulative|Returns the Student's t-distribution.
T.INV|Statistical|probability, deg_freedom|Returns the inverse of the Student's t-distribution.
T.TEST|Statistical|array1, array2, tails, type|Returns the probability associated with a Student's t-Test.
CHISQ.DIST|Statistical|x, deg_freedom, cumulative|Returns the chi-squared distribution.
CONFIDENCE.NORM|Statistical|alpha, standard_dev, size|Returns the confidence interval for a population mean.
IF|Logical|logical_test, [value_if_true], [value_if_false]|Checks whether a condition is met, and returns one value if TRUE, and another if FALSE.
IFS|Logical|logical_test1, value_if_true1, ...|Checks whether one or more conditions are met and returns the value for the first TRUE condition.
IFERROR|Logical|value, value_if_error|Returns value_if_error if expression is an error, otherwise the expression's value.
IFNA|Logical|value, value_if_na|Returns the value you specify if the expression resolves to #N/A.
AND|Logical|logical1, [logical2], ...|Returns TRUE if all arguments are TRUE.
OR|Logical|logical1, [logical2], ...|Returns TRUE if any argument is TRUE.
NOT|Logical|logical|Reverses the logic of its argument.
XOR|Logical|logical1, [logical2], ...|Returns a logical exclusive OR of all arguments.
SWITCH|Logical|expression, value1, result1, [default_or_value2], ...|Evaluates an expression against a list of values and returns the matching result.
TRUE|Logical||Returns the logical value TRUE.
FALSE|Logical||Returns the logical value FALSE.
LET|Logical|name1, value1, [name2, value2], ..., calculation|Assigns names to calculation results.
LAMBDA|Logical|[parameter1, ...], calculation|Creates a custom, reusable function.
MAP|Logical|array1, lambda|Returns an array formed by mapping each value through a LAMBDA.
REDUCE|Logical|initial_value, array, lambda|Reduces an array to an accumulated value.
SCAN|Logical|initial_value, array, lambda|Scans an array and returns each intermediate value.
BYROW|Logical|array, lambda|Applies a LAMBDA to each row.
BYCOL|Logical|array, lambda|Applies a LAMBDA to each column.
MAKEARRAY|Logical|rows, cols, lambda|Returns a calculated array of a specified row and column size.
VLOOKUP|Lookup & Reference|lookup_value, table_array, col_index_num, [range_lookup]|Looks for a value in the leftmost column of a table and returns a value in the same row.
HLOOKUP|Lookup & Reference|lookup_value, table_array, row_index_num, [range_lookup]|Looks for a value in the top row of a table and returns a value in the same column.
XLOOKUP|Lookup & Reference|lookup_value, lookup_array, return_array, [if_not_found], [match_mode], [search_mode]|Searches a range or array for a match and returns the corresponding item.
XMATCH|Lookup & Reference|lookup_value, lookup_array, [match_mode], [search_mode]|Returns the relative position of an item in an array.
LOOKUP|Lookup & Reference|lookup_value, lookup_vector, [result_vector]|Looks up a value in a one-row or one-column range.
INDEX|Lookup & Reference|array, row_num, [column_num]|Returns a value or reference of the cell at the intersection of a row and column.
MATCH|Lookup & Reference|lookup_value, lookup_array, [match_type]|Returns the relative position of an item in an array.
CHOOSE|Lookup & Reference|index_num, value1, [value2], ...|Chooses a value from a list based on an index number.
OFFSET|Lookup & Reference|reference, rows, cols, [height], [width]|Returns a reference offset from a given reference.
INDIRECT|Lookup & Reference|ref_text, [a1]|Returns the reference specified by a text string.
ADDRESS|Lookup & Reference|row_num, column_num, [abs_num], [a1], [sheet_text]|Creates a cell reference as text.
ROW|Lookup & Reference|[reference]|Returns the row number of a reference.
ROWS|Lookup & Reference|array|Returns the number of rows in a reference or array.
COLUMN|Lookup & Reference|[reference]|Returns the column number of a reference.
COLUMNS|Lookup & Reference|array|Returns the number of columns in a reference or array.
TRANSPOSE|Lookup & Reference|array|Converts a vertical range to horizontal or vice versa.
FILTER|Lookup & Reference|array, include, [if_empty]|Filters a range of data based on criteria you define.
SORT|Lookup & Reference|array, [sort_index], [sort_order], [by_col]|Sorts the contents of a range or array.
SORTBY|Lookup & Reference|array, by_array1, [sort_order1], ...|Sorts a range or array based on the values in a corresponding range.
UNIQUE|Lookup & Reference|array, [by_col], [exactly_once]|Returns the unique values from a range or array.
TAKE|Lookup & Reference|array, rows, [columns]|Returns rows or columns from the start or end of an array.
DROP|Lookup & Reference|array, rows, [columns]|Excludes rows or columns from the start or end of an array.
VSTACK|Lookup & Reference|array1, [array2], ...|Appends arrays vertically.
HSTACK|Lookup & Reference|array1, [array2], ...|Appends arrays horizontally.
CHOOSEROWS|Lookup & Reference|array, row_num1, [row_num2], ...|Returns the specified rows from an array.
CHOOSECOLS|Lookup & Reference|array, col_num1, [col_num2], ...|Returns the specified columns from an array.
TOCOL|Lookup & Reference|array, [ignore], [scan_by_column]|Returns the array in a single column.
TOROW|Lookup & Reference|array, [ignore], [scan_by_column]|Returns the array in a single row.
WRAPROWS|Lookup & Reference|vector, wrap_count, [pad_with]|Wraps a row or column of values by rows.
WRAPCOLS|Lookup & Reference|vector, wrap_count, [pad_with]|Wraps a row or column of values by columns.
EXPAND|Lookup & Reference|array, rows, [columns], [pad_with]|Expands an array to the specified dimensions.
FORMULATEXT|Lookup & Reference|reference|Returns the formula at the given reference as text.
CONCATENATE|Text|text1, [text2], ...|Joins several text strings into one text string.
CONCAT|Text|text1, [text2], ...|Concatenates a list or range of text strings.
TEXTJOIN|Text|delimiter, ignore_empty, text1, [text2], ...|Concatenates text with a delimiter.
LEFT|Text|text, [num_chars]|Returns the specified number of characters from the start of a text string.
RIGHT|Text|text, [num_chars]|Returns the specified number of characters from the end of a text string.
MID|Text|text, start_num, num_chars|Returns characters from the middle of a text string.
LEN|Text|text|Returns the number of characters in a text string.
UPPER|Text|text|Converts text to uppercase.
LOWER|Text|text|Converts text to lowercase.
PROPER|Text|text|Capitalizes the first letter in each word.
TRIM|Text|text|Removes extra spaces from text.
CLEAN|Text|text|Removes all nonprintable characters from text.
SUBSTITUTE|Text|text, old_text, new_text, [instance_num]|Replaces existing text with new text in a text string.
REPLACE|Text|old_text, start_num, num_chars, new_text|Replaces part of a text string with a different text string.
FIND|Text|find_text, within_text, [start_num]|Returns the starting position of one text string within another (case-sensitive).
SEARCH|Text|find_text, within_text, [start_num]|Returns the position of text (not case-sensitive, wildcards allowed).
TEXT|Text|value, format_text|Formats a number and converts it to text.
VALUE|Text|text|Converts a text string that represents a number to a number.
NUMBERVALUE|Text|text, [decimal_separator], [group_separator]|Converts text to a number in a locale-independent way.
FIXED|Text|number, [decimals], [no_commas]|Formats a number as text with a fixed number of decimals.
DOLLAR|Text|number, [decimals]|Converts a number to text using currency format.
REPT|Text|text, number_times|Repeats text a given number of times.
EXACT|Text|text1, text2|Checks whether two text strings are exactly the same.
CHAR|Text|number|Returns the character specified by the code number.
CODE|Text|text|Returns a numeric code for the first character in a text string.
UNICHAR|Text|number|Returns the Unicode character referenced by the numeric value.
UNICODE|Text|text|Returns the number corresponding to the first character of the text.
T|Text|value|Returns the text referred to by value.
TEXTBEFORE|Text|text, delimiter, [instance_num], [match_mode], [match_end], [if_not_found]|Returns text that occurs before a delimiter.
TEXTAFTER|Text|text, delimiter, [instance_num], [match_mode], [match_end], [if_not_found]|Returns text that occurs after a delimiter.
TEXTSPLIT|Text|text, col_delimiter, [row_delimiter], [ignore_empty], [match_mode], [pad_with]|Splits text into rows or columns using delimiters.
HYPERLINK|Text|link_location, [friendly_name]|Creates a link (shows the friendly name).
DATE|Date & Time|year, month, day|Returns the serial number of a particular date.
TIME|Date & Time|hour, minute, second|Returns the serial number of a particular time.
TODAY|Date & Time||Returns the current date.
NOW|Date & Time||Returns the current date and time.
YEAR|Date & Time|serial_number|Returns the year of a date.
MONTH|Date & Time|serial_number|Returns the month of a date (1-12).
DAY|Date & Time|serial_number|Returns the day of the month (1-31).
HOUR|Date & Time|serial_number|Returns the hour (0-23).
MINUTE|Date & Time|serial_number|Returns the minute (0-59).
SECOND|Date & Time|serial_number|Returns the second (0-59).
WEEKDAY|Date & Time|serial_number, [return_type]|Returns the day of the week.
WEEKNUM|Date & Time|serial_number, [return_type]|Returns the week number in the year.
ISOWEEKNUM|Date & Time|date|Returns the ISO week number of the year.
DATEVALUE|Date & Time|date_text|Converts a date in the form of text to a serial number.
TIMEVALUE|Date & Time|time_text|Converts a time in the form of text to a serial number.
EDATE|Date & Time|start_date, months|Returns the date that is the indicated number of months before or after the start date.
EOMONTH|Date & Time|start_date, months|Returns the last day of the month before or after a number of months.
DAYS|Date & Time|end_date, start_date|Returns the number of days between two dates.
DAYS360|Date & Time|start_date, end_date, [method]|Days between two dates based on a 360-day year.
DATEDIF|Date & Time|start_date, end_date, unit|Calculates the number of days, months or years between two dates.
YEARFRAC|Date & Time|start_date, end_date, [basis]|Returns the year fraction between two dates.
NETWORKDAYS|Date & Time|start_date, end_date, [holidays]|Returns the number of whole workdays between two dates.
NETWORKDAYS.INTL|Date & Time|start_date, end_date, [weekend], [holidays]|Workdays between two dates with custom weekends.
WORKDAY|Date & Time|start_date, days, [holidays]|Returns the date before or after a number of workdays.
WORKDAY.INTL|Date & Time|start_date, days, [weekend], [holidays]|Workday date with custom weekends.
PMT|Financial|rate, nper, pv, [fv], [type]|Calculates the payment for a loan based on constant payments and a constant interest rate.
IPMT|Financial|rate, per, nper, pv, [fv], [type]|Returns the interest payment for a given period.
PPMT|Financial|rate, per, nper, pv, [fv], [type]|Returns the principal payment for a given period.
PV|Financial|rate, nper, pmt, [fv], [type]|Returns the present value of an investment.
FV|Financial|rate, nper, pmt, [pv], [type]|Returns the future value of an investment.
NPER|Financial|rate, pmt, pv, [fv], [type]|Returns the number of periods for an investment.
RATE|Financial|nper, pmt, pv, [fv], [type], [guess]|Returns the interest rate per period of an annuity.
NPV|Financial|rate, value1, [value2], ...|Returns the net present value of an investment.
XNPV|Financial|rate, values, dates|Returns the net present value for a schedule of cash flows.
IRR|Financial|values, [guess]|Returns the internal rate of return for a series of cash flows.
XIRR|Financial|values, dates, [guess]|Returns the internal rate of return for a schedule of cash flows.
MIRR|Financial|values, finance_rate, reinvest_rate|Returns the modified internal rate of return.
EFFECT|Financial|nominal_rate, npery|Returns the effective annual interest rate.
NOMINAL|Financial|effect_rate, npery|Returns the annual nominal interest rate.
SLN|Financial|cost, salvage, life|Returns straight-line depreciation.
SYD|Financial|cost, salvage, life, per|Returns sum-of-years' digits depreciation.
DB|Financial|cost, salvage, life, period, [month]|Returns depreciation using the fixed-declining balance method.
DDB|Financial|cost, salvage, life, period, [factor]|Returns depreciation using the double-declining balance method.
CUMIPMT|Financial|rate, nper, pv, start_period, end_period, type|Returns the cumulative interest paid between two periods.
CUMPRINC|Financial|rate, nper, pv, start_period, end_period, type|Returns the cumulative principal paid between two periods.
ISBLANK|Information|value|Returns TRUE if the value is blank.
ISNUMBER|Information|value|Returns TRUE if the value is a number.
ISTEXT|Information|value|Returns TRUE if the value is text.
ISLOGICAL|Information|value|Returns TRUE if the value is a logical value.
ISERROR|Information|value|Returns TRUE if the value is any error value.
ISERR|Information|value|Returns TRUE if the value is any error value except #N/A.
ISNA|Information|value|Returns TRUE if the value is the #N/A error value.
ISEVEN|Information|number|Returns TRUE if the number is even.
ISODD|Information|number|Returns TRUE if the number is odd.
ISFORMULA|Information|reference|Returns TRUE if there is a reference to a cell that contains a formula.
ISREF|Information|value|Returns TRUE if the value is a reference.
NA|Information||Returns the error value #N/A.
N|Information|value|Returns a value converted to a number.
TYPE|Information|value|Returns a number indicating the data type of a value.
ERROR.TYPE|Information|error_val|Returns a number corresponding to an error type.
CELL|Information|info_type, [reference]|Returns information about the formatting, location or contents of a cell.
SHEET|Information|[value]|Returns the sheet number of the referenced sheet.
SHEETS|Information|[reference]|Returns the number of sheets in a reference.
DEC2BIN|Engineering|number, [places]|Converts a decimal number to binary.
DEC2HEX|Engineering|number, [places]|Converts a decimal number to hexadecimal.
DEC2OCT|Engineering|number, [places]|Converts a decimal number to octal.
BIN2DEC|Engineering|number|Converts a binary number to decimal.
HEX2DEC|Engineering|number|Converts a hexadecimal number to decimal.
OCT2DEC|Engineering|number|Converts an octal number to decimal.
BITAND|Engineering|number1, number2|Returns a bitwise 'And' of two numbers.
BITOR|Engineering|number1, number2|Returns a bitwise 'Or' of two numbers.
BITXOR|Engineering|number1, number2|Returns a bitwise 'Exclusive Or' of two numbers.
CONVERT|Engineering|number, from_unit, to_unit|Converts a number from one measurement system to another.
DELTA|Engineering|number1, [number2]|Tests whether two values are equal.
ERF|Engineering|lower_limit, [upper_limit]|Returns the error function.
`;
  const H = {};
  T.trim().split('\n').forEach(function (line) {
    const p = line.split('|');
    H[p[0]] = { c: p[1], a: p[2], d: p[3] };
  });
  OX.FnHelp = H;
  // Give every other registered function a category guess so they show up under "All"
  OX.fnHelpFill = function () {
    Object.keys(OX.Functions).forEach(function (n) { if (!H[n]) H[n] = { c: 'More Functions', a: '…', d: '' }; });
  };
})(globalThis.OX = globalThis.OX || {});
