# @sethucms/adapter-bigquery

BigQuery adapter. **Read-only, always.** Needs the `@google-cloud/bigquery` package (peer dependency).

```ts
const adapter = new BigQueryAdapter();
await adapter.connect({
  connectionId: "c1",
  config: { projectId: "my-project-1234", dataset: "shop", location: "EU", maxBytesBilled: 1_000_000_000, keys: "orders:order_id, customers:id" },
  credentials: { serviceAccount: "<service account key JSON>" },
  readOnly: true,
});
```

- **Cost guards.** Every statement is priced with a dry run first and refused when it would read more than `maxBytesBilled` (default 1 GB); the real run carries the same limit, so Google refuses it too.
- **Row identity.** BigQuery has no primary keys. Name the key column of each table in `keys` (`table:column`, comma separated, or an object). It should be unique. A table or view without one is not offered.
- **Reads.** Tables and views come from `INFORMATION_SCHEMA`. A lookup by key reads the key column of the whole table, and `LIMIT/OFFSET` paging bills the skipped rows too, so keep filters narrow.
- **Safety.** Only `SELECT` is ever sent; values are named query parameters; names are checked and quoted; Google's error text is never returned. Use a service account that can only read the dataset and run jobs.

**Tested only against an in-memory stand-in** (SQL run on SQLite). Never run against real BigQuery. `tests/live.test.ts` does that when `SETHUCMS_TEST_BIGQUERY_PROJECT`, `SETHUCMS_TEST_BIGQUERY_DATASET` and `SETHUCMS_TEST_BIGQUERY_KEYS` are set. Licence: MIT.
