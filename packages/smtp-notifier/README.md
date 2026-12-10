# SMTP Email

Sends Bangzi notifications through an SMTP server configured by the channel administrator. Supports implicit TLS, required STARTTLS, or an explicitly selected plaintext mode. Authentication uses SMTP AUTH PLAIN when credentials are configured.

## Setup

Enter the SMTP host and port, choose the server's TLS mode, and provide sender and comma-separated recipient addresses. Credentials are optional for trusted relays; the password is stored using Bangzi's encrypted secret configuration.

Common ports are 587 for STARTTLS, 465 for implicit TLS, and 25 for a trusted plaintext relay. The plugin connects only to the configured host and port. It does not follow SMTP redirects or use alternate hosts.

Use the channel's test action to verify connectivity and delivery.
