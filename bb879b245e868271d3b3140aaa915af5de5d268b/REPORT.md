# Live test report

Commit bb879b245e868271d3b3140aaa915af5de5d268b

**18 passed, 0 failed, 0 skipped**

| Device | Test | Result | ms | Error |
|---|---|---|---|---|
| android-chrome | 1. demo code opens the demo shop in English | PASS | 7540 |  |
| android-chrome | 2. Appearance: colour changes instantly and is remembered | PASS | 935 |  |
| android-chrome | 3. New customer: keyboard ready, 3 fields, one tap saves | PASS | 2013 |  |
| android-chrome | 4. Search on home, open the customer, delete is blocked while money is due | PASS | 507 |  |
| android-chrome | 5. You gave ₹: entry opens for that customer, cursor in amount, one tap saves | PASS | 1714 |  |
| android-chrome | 6. Home shows totals and sorts the list | PASS | 596 |  |
| android-chrome | 7. You got ₹: full payment in one tap, balance becomes 0 | PASS | 1773 |  |
| android-chrome | 8. Delete at ₹0: gone from lists, history kept | PASS | 1576 |  |
| android-chrome | 9. Speed: screens open from memory | PASS | 830 |  |
| iphone-safari | 1. demo code opens the demo shop in English | PASS | 8544 |  |
| iphone-safari | 2. Appearance: colour changes instantly and is remembered | PASS | 2388 |  |
| iphone-safari | 3. New customer: keyboard ready, 3 fields, one tap saves | PASS | 3546 |  |
| iphone-safari | 4. Search on home, open the customer, delete is blocked while money is due | PASS | 1456 |  |
| iphone-safari | 5. You gave ₹: entry opens for that customer, cursor in amount, one tap saves | PASS | 2839 |  |
| iphone-safari | 6. Home shows totals and sorts the list | PASS | 2017 |  |
| iphone-safari | 7. You got ₹: full payment in one tap, balance becomes 0 | PASS | 2451 |  |
| iphone-safari | 8. Delete at ₹0: gone from lists, history kept | PASS | 2428 |  |
| iphone-safari | 9. Speed: screens open from memory | PASS | 2345 |  |

## Timings (ms)

```json
{
  "android-chrome": {
    "timings": {
      "open demo page": 510,
      "demo sign-in → home": 6918,
      "tap New → name box ready": 151,
      "save new customer + credit": 1447,
      "tap customer → customer page": 344,
      "save credit for existing customer": 1529,
      "save payment → back to customer": 1366,
      "delete customer": 854,
      "home → More menu → customers (cached)": 399,
      "page ttfb": 36,
      "page domReady": 52,
      "page load": 98
    },
    "consoleErrors": [],
    "customer": "Live Test 1205154055"
  },
  "iphone-safari": {
    "timings": {
      "open demo page": 308,
      "demo sign-in → home": 8037,
      "tap New → name box ready": 1019,
      "save new customer + credit": 1876,
      "tap customer → customer page": 1239,
      "save credit for existing customer": 2054,
      "save payment → back to customer": 1586,
      "delete customer": 1221,
      "home → More menu → customers (cached)": 1746,
      "page ttfb": 43,
      "page domReady": 80,
      "page load": 112
    },
    "consoleErrors": [],
    "customer": "Live Test 1205154066"
  }
}
```
