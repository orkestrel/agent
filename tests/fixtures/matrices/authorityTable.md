# AuthorityTable

What decision verdict and zone does an `AuthorityTable` instance paired with a compiled exclusive table produce across tool `name`, `pure`, `untrusted`, and `consequential` annotations?

## Reading

Every row matches when all non-blank condition cells hold under the matrix evaluator. Blank condition cells accept any value. Outcomes use single positive scalars; the `holds` state matches the shipped table adapter, the `owed <unit>` state marks planned behavior, and the `out` state marks retired rows.

## Axes

| column        | part      | from                                                                     |
| ------------- | --------- | ------------------------------------------------------------------------ |
| name          | condition | Tool `call.name` (`read \| list`, `write`, `none read \| list \| write`) |
| pure          | condition | Advertised tool `annotations.pure` (`true`, `false`)                     |
| untrusted     | condition | Advertised tool `annotations.untrusted` (`true`, `false`)                |
| consequential | condition | Advertised tool `annotations.consequential` (`true`, `false`)            |
| verdict       | outcome   | Adapter verdict (`allow`, `ask`, `deny`)                                 |
| zone          | outcome   | Adapter decision zone (`files`, `effects`, `default`, `quarantine`)      |

### Rule evaluation

| id               | name                       | pure  | untrusted | consequential | verdict | zone       | why                                                                                                          | state | today |
| ---------------- | -------------------------- | ----- | --------- | ------------- | ------- | ---------- | ------------------------------------------------------------------------------------------------------------ | ----- | ----- |
| authorityTable-1 | read \| list               | true  | false     |               | allow   | files      | Returns `allow` in `files` when `name` is `read` or `list`, `pure` is `true`, and `untrusted` is `false`.    | holds |       |
| authorityTable-2 | read \| list               | false | false     |               | ask     | files      | Returns `ask` in `files` when `name` is `read` or `list`, `pure` is `false`, and `untrusted` is `false`.     | holds |       |
| authorityTable-3 | write                      |       | false     |               | ask     | files      | Returns `ask` in `files` when `name` is `write` and `untrusted` is `false`.                                  | holds |       |
| authorityTable-4 | none read \| list \| write |       | false     | true          | ask     | effects    | Returns `ask` in `effects` when `name` is unlisted, `untrusted` is `false`, and `consequential` is `true`.   | holds |       |
| authorityTable-5 | none read \| list \| write |       | false     | false         | deny    | default    | Returns `deny` in `default` when `name` is unlisted, `untrusted` is `false`, and `consequential` is `false`. | holds |       |
| authorityTable-6 |                            |       | true      |               | deny    | quarantine | Returns `deny` in `quarantine` whenever `untrusted` is `true`.                                               | holds |       |
