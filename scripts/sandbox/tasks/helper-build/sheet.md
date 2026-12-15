# Spreadsheet

`evaluate(cells)` takes an object from cell names (`A1` to `Z99`) to the text typed into them and returns an object with the
same names and each cell's value: a number, a string, `true` or `false`, or an error, which is one of the strings
`#CYCLE!`, `#DIV/0!`, `#VALUE!`, `#NAME?`.

1. Text that does not start with `=` is a number if it is digits with an optional leading `-` and an optional decimal part
   (`-3`, `2.50`), and otherwise a string, exactly as typed.
2. Text that starts with `=` is a formula: numbers, strings in double quotes, `TRUE`, `FALSE`, cell names, brackets,
   function calls and operators. Spaces between them mean nothing. Cell names, function names, `TRUE` and `FALSE` may be
   in either case.
3. Operators, from the one that binds tightest: a minus sign in front of a value; `^`; `*` and `/`; `+` and `-`; `&` (joins
   two texts); the comparisons `=`, `<>`, `<`, `<=`, `>`, `>=`. Operators of one level group from the left, `^` included. So
   `=-2^2` is 4 and `=2^3^2` is 64. A minus sign may also follow an operator: `=2^-1` is 0.5.
4. A cell that is not in `cells` is empty. A formula that is only the name of an empty cell gives 0.
5. Where a number is needed: `true` is 1, `false` is 0, an empty cell is 0, a string that has the form of a number in rule 1 is that
   number, and any other string is `#VALUE!`. A result that is not a finite number is `#VALUE!`, except that dividing by
   zero is `#DIV/0!`.
6. Where a text is needed: a number is written as JavaScript writes it, `true` is `TRUE`, `false` is `FALSE`, an empty cell is the
   empty text.
7. In a comparison nothing is converted, except that an empty cell counts as 0 beside a number, as the empty text beside a string, as
   `false` beside a `true` or `false`, and as equal to another empty cell. Strings are compared without regard to case, in the order of their
   lower-case characters. Values of different kinds are never equal, and every number is below every string, which
   is below `false`, which is below `true`.
8. When an operand is an error, the result is that error. When both are, it is the left one's. An error in an operand comes
   before a `#VALUE!` that converting the other operand would give.
9. Functions: `SUM`, `MIN`, `MAX` and `COUNT` take one or more arguments, each a value or a range such as `B2:C4` (either corner
   may come first). From a range, only numbers count: strings, `true`, `false` and empty cells in it are skipped. An argument that is not a range
   is converted to a number by rule 5, also when it is the name of a single cell, and a `#VALUE!` from that conversion is that
   argument's error, in its place among the others (the order of rule 8 is for operators only). An error in any argument or
   anywhere in a range is the result: the first one, going through the arguments from the left and through a range row by row.
   `COUNT` counts the numbers. `MIN` and `MAX` of no numbers are 0.
10. `IF(test, a, b)` gives `a` when the test is `true` or a number other than 0, and `b` when it is `false`, 0 or an empty cell. A string as the test
    is `#VALUE!`. The branch that is not taken is not worked out, so an error in it does not matter. Without `b` it
    gives `false`. `IFERROR(a, b)` gives `a`, or `b` when `a` is an error. A branch or an argument that is only the name of an empty cell gives 0.
11. A range anywhere but directly as an argument of the four functions of rule 9 is `#VALUE!`. A name that is not a function, or a
    word that is not a cell, is `#NAME?`. The wrong number of arguments for `IF` or `IFERROR` is `#VALUE!`. Formulas are otherwise well formed.
12. A formula refers to every cell named in it, including each cell of a range and cells in a branch that is not taken. A cell that
    refers to itself, directly or through other cells, is `#CYCLE!`, and nothing in its own formula changes that. A cell that
    only refers to such a cell is not on the cycle: it meets `#CYCLE!` as an ordinary error.
