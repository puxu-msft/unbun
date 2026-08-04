from cc_patch.features import agent_model, channels, source_exec


def test_every_unsupported_feature_sample_has_a_machine_readable_reason_code():
    samples = {
        "source-exec": source_exec.FEATURE.detect(b"no bun source marker"),
        "agent-model": agent_model.FEATURE.detect(b"no model schema"),
        "channels": channels.FEATURE.detect(b"no channel decision function"),
    }
    unsupported = {
        name: status
        for name, status in samples.items()
        if status.state == "unsupported"
    }

    # Positive control: without real unsupported samples, the non-empty-code assertion vacuously passes.
    assert set(unsupported) == {"source-exec", "agent-model", "channels"}
    assert all(status.detail_codes for status in unsupported.values())
    assert {name: status.detail_codes for name, status in unsupported.items()} == {
        "source-exec": (source_exec.UNSUPPORTED_CODE,),
        "agent-model": (agent_model.UNKNOWN_VARIANT_CODE,),
        "channels": (channels.DECISION_MISSING_CODE,),
    }
