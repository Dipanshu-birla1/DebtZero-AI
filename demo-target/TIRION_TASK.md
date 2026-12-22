# Tirion repair task

You are the coding worker for DebtZero AI.

Fix the bug in src/divide.js so that all tests in test/divide.test.js pass.

Rules:
1. Only modify src/divide.js.
2. Do not modify test files, this task file, package files, or other files.
3. Do not install packages or access external services.
4. Preserve correct division behavior for valid finite numbers.
5. Reject non-finite operands with TypeError.
6. Reject a zero divisor with RangeError.
7. Run: node --test test/divide.test.js
8. Report exactly what you changed and the test result.

Make the smallest safe repair. Do not claim success unless the test command passes.
