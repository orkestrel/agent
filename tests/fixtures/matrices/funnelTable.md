# FunnelTable

What transition action and optional cause does a compiled `FunnelTable` instance paired with `FUNNEL_ROWS` decide across `phase`, `last`, `fits`, `spare`, and `outcome`?

## Reading

Every row matches when all non-blank condition cells hold under the matrix evaluator. Blank condition cells accept any value. Outcomes use single positive scalars; the `holds` state matches the shipped funnel transition table, the `owed <unit>` state marks planned behavior, and the `out` state marks retired rows.

## Axes

| column  | part      | from                                                                                                 |
| ------- | --------- | ---------------------------------------------------------------------------------------------------- |
| phase   | condition | Transition phase (`before`, `after`)                                                                 |
| last    | condition | Final-stage indicator (`true`, `false`)                                                              |
| fits    | condition | Request prompt fit indicator (`true`, `false`)                                                       |
| spare   | condition | Stage budget headroom indicator (`true`, `false`)                                                    |
| outcome | condition | Stage outcome (`accept`, `conflict`, `fault`, `error`, `refuse`, `unconfirmed`)                      |
| action  | outcome   | Transition action (`skip`, `execute`, `answer`, `abstain`, `fail`, `defer`)                          |
| cause   | outcome   | Transition cause (`long`, `unavailable`, `conflict`, `fault`, `error`, `unsupported`, `unconfirmed`) |

### Rule evaluation

| id             | phase  | last  | fits  | spare | outcome     | action  | cause       | why                                                                                                                        | state | today |
| -------------- | ------ | ----- | ----- | ----- | ----------- | ------- | ----------- | -------------------------------------------------------------------------------------------------------------------------- | ----- | ----- |
| funnelTable-1  | before | false | false |       |             | skip    | long        | Returns `skip` with `long` when `phase` is `before`, `last` is `false`, and `fits` is `false`.                             | holds |       |
| funnelTable-2  | before | true  | false |       |             | abstain | long        | Returns `abstain` with `long` when `phase` is `before`, `last` is `true`, and `fits` is `false`.                           | holds |       |
| funnelTable-3  | before | false | true  | false |             | skip    | unavailable | Returns `skip` with `unavailable` when `phase` is `before`, `last` is `false`, `fits` is `true`, and `spare` is `false`.   | holds |       |
| funnelTable-4  | before | true  | true  | false |             | abstain | unavailable | Returns `abstain` with `unavailable` when `phase` is `before`, `last` is `true`, `fits` is `true`, and `spare` is `false`. | holds |       |
| funnelTable-5  | before |       | true  | true  |             | execute |             | Returns `execute` when `phase` is `before`, `fits` is `true`, and `spare` is `true`.                                       | holds |       |
| funnelTable-6  | after  |       |       |       | accept      | answer  |             | Returns `answer` when `phase` is `after` and `outcome` is `accept`.                                                        | holds |       |
| funnelTable-7  | after  |       |       |       | conflict    | abstain | conflict    | Returns `abstain` with `conflict` when `phase` is `after` and `outcome` is `conflict`.                                     | holds |       |
| funnelTable-8  | after  |       |       |       | fault       | abstain | fault       | Returns `abstain` with `fault` when `phase` is `after` and `outcome` is `fault`.                                           | holds |       |
| funnelTable-9  | after  | true  |       |       | error       | fail    |             | Returns `fail` when `phase` is `after`, `last` is `true`, and `outcome` is `error`.                                        | holds |       |
| funnelTable-10 | after  | false |       |       | error       | defer   | error       | Returns `defer` with `error` when `phase` is `after`, `last` is `false`, and `outcome` is `error`.                         | holds |       |
| funnelTable-11 | after  | false |       |       | refuse      | defer   | unsupported | Returns `defer` with `unsupported` when `phase` is `after`, `last` is `false`, and `outcome` is `refuse`.                  | holds |       |
| funnelTable-12 | after  | true  |       |       | refuse      | abstain | unsupported | Returns `abstain` with `unsupported` when `phase` is `after`, `last` is `true`, and `outcome` is `refuse`.                 | holds |       |
| funnelTable-13 | after  | false |       |       | unconfirmed | defer   | unconfirmed | Returns `defer` with `unconfirmed` when `phase` is `after`, `last` is `false`, and `outcome` is `unconfirmed`.             | holds |       |
| funnelTable-14 | after  | true  |       |       | unconfirmed | abstain | unconfirmed | Returns `abstain` with `unconfirmed` when `phase` is `after`, `last` is `true`, and `outcome` is `unconfirmed`.            | holds |       |
