# Authority

What decision verdict and zone does `Authority.evaluate` paired with `resolveDecision` produce across rule verdict, fallback verdict, and consequential annotation?

## Reading

Every row matches when all non-blank condition cells hold under the matrix evaluator. Blank condition cells accept any value. Outcomes use single positive scalars; `holds` means the rule matches the current implementation, `owed <unit>` marks planned behavior not yet implemented, and `out` marks retired rules.

## Axes

| column        | part      | from                                                                             |
| ------------- | --------- | -------------------------------------------------------------------------------- |
| rule          | condition | First matching rule result (`match-allow`, `match-deny`, `match-ask`, `miss`)    |
| fallback      | condition | Configured `AuthorityOptions.fallback.verdict` (`allow`, `deny`, `ask`)          |
| consequential | condition | Advertised tool `annotations.consequential` (`true`, `false`)                    |
| verdict       | outcome   | Resolved verdict from `resolveDecision(authority.evaluate(context), definition)` |
| zone          | outcome   | Resolved decision zone (`rule-zone`, `fallback-zone`)                            |

### Rule Evaluation

| id          | rule        | fallback | consequential | verdict | zone          | why                                                                                                              | state | today |
| ----------- | ----------- | -------- | ------------- | ------- | ------------- | ---------------------------------------------------------------------------------------------------------------- | ----- | ----- |
| authority-1 | match-allow |          | false         | allow   | rule-zone     | Returns `allow` in the `rule-zone` when `match-allow` hits a non-`consequential` tool.                           | holds |       |
| authority-2 | match-allow |          | true          | ask     | rule-zone     | Raises `match-allow` to `ask` in the `rule-zone` when `consequential` is `true`.                                 | holds |       |
| authority-3 | match-deny  |          |               | deny    | rule-zone     | Returns `deny` in the `rule-zone` whenever a `match-deny` rule applies.                                          | holds |       |
| authority-4 | match-ask   |          |               | ask     | rule-zone     | Returns `ask` in the `rule-zone` whenever a `match-ask` rule applies.                                            | holds |       |
| authority-5 | miss        | allow    | false         | allow   | fallback-zone | Returns `allow` in the `fallback-zone` when rules `miss`, `fallback` is `allow`, and `consequential` is `false`. | holds |       |
| authority-6 | miss        | allow    | true          | ask     | fallback-zone | Raises `fallback` `allow` to `ask` in the `fallback-zone` when rules `miss` and `consequential` is `true`.       | holds |       |
| authority-7 | miss        | deny     |               | deny    | fallback-zone | Returns `deny` in the `fallback-zone` when rules `miss` and `fallback` is `deny`.                                | holds |       |
| authority-8 | miss        | ask      |               | ask     | fallback-zone | Returns `ask` in the `fallback-zone` when rules `miss` and `fallback` is `ask`.                                  | holds |       |
