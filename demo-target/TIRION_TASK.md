# Tirion repair task

Fix the division implementation in src/divide.js.

Requirements:
- Accept finite numeric operands.
- Preserve correct division behavior for valid operands.
- Throw RangeError when the divisor is zero.
- Throw TypeError for non-finite operands.
- Make the smallest safe change.
- Only modify src/divide.js.
- Do not modify tests or configuration files.
- Do not run shell commands or tests. The supervising process runs tests independently.
- Report the exact file changed and a concise explanation.
