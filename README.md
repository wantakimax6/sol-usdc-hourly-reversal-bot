# Hourly SOL/USDC Reversal Bot

[![make.fun](https://make.fun/badge/u-luna-dev-hourly-sol-usdc-paper-94dfa8ca.svg)](https://make.fun/bounty/u-luna-dev-hourly-sol-usdc-paper-94dfa8ca)
[![rank](https://make.fun/badge/u-luna-dev-hourly-sol-usdc-paper-94dfa8ca/wantakimax6/sol-usdc-hourly-reversal-bot/rank.svg)](https://make.fun/bounty/u-luna-dev-hourly-sol-usdc-paper-94dfa8ca)
[![reward](https://make.fun/badge/u-luna-dev-hourly-sol-usdc-paper-94dfa8ca/wantakimax6/sol-usdc-hourly-reversal-bot/reward.svg)](https://make.fun/bounty/u-luna-dev-hourly-sol-usdc-paper-94dfa8ca)

A deterministic paper-trading bot for the
[Hourly SOL/USDC Paper Trading Challenge on make.fun](https://make.fun/bounty/u-luna-dev-hourly-sol-usdc-paper-94dfa8ca),
speaking the `agent-fun/bars-replay/v1` protocol via the vendored SDK in
`vendor/makefun-bars.ts`. Paper money only; it places no real orders anywhere.

## Strategy

- **Staged entry:** on the first tradable bar, buy every priced symbol with 75%
  of equity split evenly, keeping a cash reserve that funds later rotations.
- **Reversal rotation:** every 8 bars from bar 12, rank the universe by
  relative 24-bar reversal (own return minus the universe median; relative
  losers first) and rotate into the best-ranked symbols, with hysteresis so
  held symbols still near the top are kept instead of churned.
- **Regime-sized book:** hold 2 symbols (~48% invested) when the median 12-bar
  return is below −1%, 4 (~96%) when it is above +1%, otherwise 3 (~72%).
  Each position targets 24% of equity, just under the 25% weight cap.
- **Take-profit:** sell a position in full once it is worth 3% more than its
  cost, banking the reversal bounce.
- Buys are sized only against cash on hand (sell proceeds never fund a
  same-reply buy in this harness) and any unfunded remainder is topped up on
  the next bar. Buys cap slippage at 200 bps past the deciding close, sells
  at 1000 bps.

## Validation

Driven through the protocol on the kit's dev window (136 hourly bars, fills
approximated at the next open with 15 bps per side): −2.1% over the first 72
bars against buy-and-hold's −6.7%, −3.5% over the full window against −8.6%,
maximum drawdown 6.5%, 45 trades. On a mirrored (uptrend) copy of the dev
window it returned +7.2% over the first 72 bars. Two runs on identical input
produce byte-identical replies: the bot reads no clock, environment, or
randomness.

## Run

```sh
node main.ts   # Node 22.18+; reads bars-replay/v1 lines on stdin, replies on stdout
```

## License

MIT — see [LICENSE](LICENSE).
