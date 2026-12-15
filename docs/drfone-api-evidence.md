# Dr.Fone push field verification

## What our API accepts

The receiver is `POST <production-host>/api/drfone/push`. It accepts a JSON body containing a `Data` array and authenticates with `x-api-key`. Never include the API key in evidence shared with Dr.Fone.

The latest source commit pushed to `main` is `2caea02`; confirm the production deployment is running this commit before testing. The receiver maps these Dr.Fone fields to the Master `device_master` columns:

| Dr.Fone request field | Database column |
| --- | --- |
| `CustomerName` | `customer_name` |
| `Transactionno` or `InvoiceNo` | `invoice_no` |
| `Description` or `Comments` | `comments` |

These are optional fields. If the Dr.Fone user leaves one empty, the request may contain `null` or omit the field, and there is no value for the API to store.

## Example request

Use a test device and non-sensitive dummy values. Replace the host and timestamp with a current ISO-8601 timestamp before sending.

```json
{
  "Data": [
    {
      "Imei": "999999999999999",
      "Time": "<current ISO-8601 timestamp>",
      "CustomerName": "TEST CUSTOMER",
      "Transactionno": "INV-TEST-001",
      "Description": "Test comment"
    }
  ]
}
```

The API responds with processing counts such as `inserted`, `updated`, and `skipped_older`. It does not echo customer or invoice values in its response.

## Verify what was stored

Run this in the SQL Editor for the same Master Supabase project used by the API:

```sql
select imei, test_time, customer_name, invoice_no, comments
from public.device_master
where imei = '999999999999999';
```

For a useful diagnosis, compare the result with the exact outgoing request for the same test. Redact the API key, real IMEI, and personal values, but preserve the exact property names and indicate whether each value was non-empty.

- If the outgoing request has non-empty values under the names above, the call was accepted and the record was not skipped as older, but the query still returns `NULL`, investigate the deployed API/database configuration.
- If those properties are missing, `null`, empty, or sent under different names, Dr.Fone did not provide values for the receiver to store.
- If `skipped_older` is nonzero for the record, retry with a `Time` newer than the stored `test_time`.
