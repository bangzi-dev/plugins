# Aliyun SMS

Sends Bangzi up/down notifications as SMS through
[Alibaba Cloud SMS](https://help.aliyun.com/product/28229.html)
(`SendSms` RPC API), each request signed with HMAC-SHA1.

## Setup

1. Enable SMS in the Alibaba Cloud console and create an AccessKey.
2. Add a **sign name** (签名) and pass review.
3. Create a template containing the `${name}`, `${status}` and `${url}`
   variables, e.g. `您的监控${name}状态${status}，详情：${url}`, and note its
   template code (`SMS_...`).
4. Fill in the configuration; recipients are comma-separated mobile numbers.

## Configuration

| Field | Required | Notes |
|---|---|---|
| AccessKey ID | yes | From the Alibaba Cloud console |
| AccessKey Secret | yes | Paired secret, used only to sign requests |
| Sign name | yes | The approved sign; paste it with or without the surrounding `【】` — the plugin strips one pair if present |
| Template code | yes | Must contain `${name}`, `${status}` and `${url}` |
| Phone numbers | yes | Comma-separated mobile numbers |
| Region ID | no | Defaults to `cn-hangzhou` |

## Notes

- `${status}` is `故障` on a down alert, `恢复` on recovery and `测试` for
  the test button — so one template serves all three events.
- The plugin assembles the HMAC-SHA1 signature itself (the host offers
  SHA-1 and HMAC-SHA256 only) and percent-encodes per RFC 3986, which is
  what Aliyun's signer expects; a `+` for a space would break the signature.
- Every test-button press sends a real, billed SMS.

## Testing

Use the **Send test** button on the notification channel, or:

```bash
bun test tests/notifiers.test.js
```
