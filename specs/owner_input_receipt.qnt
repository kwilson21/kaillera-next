module owner_input_receipt {
  const REMEMBER_ELIGIBILITY: bool
  var s: { sampled: bool, eligible: bool, firstAttempt: bool, sent: bool, confirmed: bool, current: bool, armed: bool }

  action init = s' = { sampled: false, eligible: false, firstAttempt: true, sent: false, confirmed: false, current: true, armed: true }
  action sample(eligible: bool): bool = all {
    not(s.sampled),
    s' = s.with("sampled", true).with("eligible", eligible),
  }
  action waitForInit = all { not(s.sampled), s' = s.with("armed", false) }
  action arm = s' = s.with("armed", true)
  // A channel may accept the sample as the current input or in later history.
  action send(ok: bool): bool = all {
    s.sampled,
    val confirm = ok and s.eligible and s.current and ((s.armed and s.firstAttempt) or REMEMBER_ELIGIBILITY)
    s' = s.with("firstAttempt", false).with("sent", s.sent or ok).with("confirmed", s.confirmed or confirm),
  }
  action replaceIdentityOrInput = s' = s.with("current", false)
  action step = {
    nondet yes = Bool.oneOf()
    any { sample(yes), send(yes), waitForInit, arm, replaceIdentityOrInput }
  }

  val canProve = s.armed and s.current and s.confirmed
  val onlyCurrentSentAuthoredInputsCanProve = not(canProve) or (s.eligible and s.sent)
  val successfulEligibleRetryCanProve = not(s.armed and s.eligible and s.sent and s.current) or canProve

  run failedFirstSendThenRetryTest =
    init.then(sample(true)).then(send(false)).expect(not(canProve))
      .then(send(true)).expect(canProve == REMEMBER_ELIGIBILITY)
  run startupInputCanProveAfterArmingTest =
    init.then(waitForInit).then(sample(true)).then(send(true)).expect(not(canProve))
      .then(arm).expect(canProve == REMEMBER_ELIGIBILITY)
  run suppressedOrReplacedInputsCannotProveTest =
    init.then(sample(false)).then(send(true)).expect(not(canProve))
      .then(init).then(sample(true)).then(send(false)).then(replaceIdentityOrInput)
      .then(send(true)).expect(not(canProve))
}

module owner_input_receipt_before {
  import owner_input_receipt(REMEMBER_ELIGIBILITY = false).*
}

module owner_input_receipt_fixed {
  import owner_input_receipt(REMEMBER_ELIGIBILITY = true).*
}
