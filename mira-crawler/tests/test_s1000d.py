"""Tests for the S1000D data module extractor (ingest/s1000d.py).

Fixtures are small hand-written modules that follow the public S1000D Issue
4.x/5.0 element names (dmodule / identAndStatusSection / content), so no
licensed technical data is needed in the repo.
"""

from __future__ import annotations

from ingest.s1000d import extract_from_s1000d, read_meta

HEADER = """<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE dmodule [
<!ENTITY ICN-BIKE-00001 SYSTEM "ICN-BIKE-00001.CGM" NDATA cgm>
]>
<dmodule xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">
<identAndStatusSection>
 <dmAddress>
  <dmIdent>
   <dmCode modelIdentCode="S1000DBIKE" systemDiffCode="AAA" systemCode="DA1"
     subSystemCode="0" subSubSystemCode="0" assyCode="00" disassyCode="00"
     disassyCodeVariant="AA" infoCode="{info}" infoCodeVariant="A" itemLocationCode="A"/>
   <language languageIsoCode="en" countryIsoCode="US"/>
   <issueInfo issueNumber="003" inWork="00"/>
  </dmIdent>
  <dmAddressItems>
   <issueDate year="2019" month="6" day="28"/>
   <dmTitle><techName>Brake system</techName><infoName>{title}</infoName></dmTitle>
  </dmAddressItems>
 </dmAddress>
 <dmStatus issueType="changed">
  <security securityClassification="{sec}"/>
  <dataRestrictions><restrictionInstructions>
   <dataDistribution>Distribution A. Approved for public release.</dataDistribution>
  </restrictionInstructions></dataRestrictions>
 </dmStatus>
</identAndStatusSection>
<content>
"""

FOOTER = "</content>\n</dmodule>\n"

PROCEDURE = """
<procedure>
 <preliminaryRqmts>
  <reqCondGroup><noConds/></reqCondGroup>
  <reqSupportEquips><supportEquipDescrGroup>
   <supportEquipDescr><name>Torque wrench</name></supportEquipDescr>
  </supportEquipDescrGroup></reqSupportEquips>
  <reqSafety><safetyRqmts>
   <warning id="warn-0001"><warningAndCautionPara>Brake cleaner is flammable. Keep away from sparks.</warningAndCautionPara></warning>
   <caution><warningAndCautionPara>Do not let cleaner touch the brake pads.</warningAndCautionPara></caution>
  </safetyRqmts></reqSafety>
 </preliminaryRqmts>
 <mainProcedure>
  <proceduralStep warningRefs="warn-0001">
   <para>Spray the brake disc with cleaner.</para>
   <proceduralStep><para>Wipe the disc with a clean cloth.</para></proceduralStep>
  </proceduralStep>
  <proceduralStep>
   <caution><warningAndCautionPara>Over-torque strips the caliper threads.</warningAndCautionPara></caution>
   <para>Torque the caliper bolts to 6 Nm.</para>
  </proceduralStep>
 </mainProcedure>
 <closeRqmts><reqCondGroup><reqCondNoRef><reqCond>Test the brake before riding.</reqCond></reqCondNoRef></reqCondGroup></closeRqmts>
</procedure>
"""

DESCRIPTION = """
<description>
 <levelledPara>
  <title>Brake system</title>
  <para>The bicycle has a front and a rear disc brake operated by hand levers.</para>
  <levelledPara>
   <title>Rear brake</title>
   <para>The rear brake caliper is mounted on the left chainstay.</para>
  </levelledPara>
 </levelledPara>
</description>
"""

FAULT = """
<faultIsolation>
 <faultIsolationProcedure>
  <fault faultCode="BRK-01"/>
  <faultDescr><descr>Rear brake squeals under load</descr></faultDescr>
  <isolationProcedure>
   <isolationMainProcedure>
    <isolationStep id="stp-0001">
     <action>Inspect the rear disc for contamination.</action>
     <isolationStepQuestion>Is the disc contaminated?</isolationStepQuestion>
     <isolationStepAnswer><yesNoAnswer>
      <yesAnswer nextActionRefId="end-0001"/><noAnswer nextActionRefId="stp-0002"/>
     </yesNoAnswer></isolationStepAnswer>
    </isolationStep>
    <isolationProcedureEnd id="end-0001"><action>Clean the disc (see cleaning procedure).</action></isolationProcedureEnd>
   </isolationMainProcedure>
  </isolationProcedure>
 </faultIsolationProcedure>
</faultIsolation>
"""


def _dm(body: str, info: str = "251", title: str = "Clean", sec: str = "01") -> bytes:
    return (HEADER.format(info=info, title=title, sec=sec) + body + FOOTER).encode()


def test_meta_has_dmc_issue_and_date():
    meta = read_meta(_dm(PROCEDURE))
    assert meta.dm_code == "DMC-S1000DBIKE-AAA-DA1-00-00-00AA-251A-A"
    assert (meta.issue_number, meta.in_work) == ("003", "00")
    assert meta.issue_date == "2019-06-28"
    assert meta.title == "Brake system - Clean"
    assert meta.language == "en-US"
    assert meta.security_classification == "01"
    assert "Distribution A" in meta.distribution


def test_every_block_carries_the_citation_and_issue():
    blocks = extract_from_s1000d(_dm(PROCEDURE))
    assert blocks
    for b in blocks:
        assert b["chunk_type"] == "s1000d"
        assert b["citation"] == "DMC-S1000DBIKE-AAA-DA1-00-00-00AA-251A-A issue 003-00"
        assert b["issue_date"] == "2019-06-28"
        assert b["page_num"] is None
        assert b["section"].startswith("Brake system - Clean")


def test_procedure_keeps_warnings_ahead_of_steps_and_numbers_substeps():
    blocks = {b["section"].split(" > ")[-1]: b["text"] for b in extract_from_s1000d(_dm(PROCEDURE))}
    prelim = blocks["Preliminary requirements"]
    assert "WARNING: Brake cleaner is flammable" in prelim
    assert "CAUTION: Do not let cleaner touch the brake pads" in prelim
    assert "Torque wrench" in prelim

    steps = blocks["Procedure"].splitlines()
    # The referenced warning is repeated right before the step it guards.
    assert steps[0].startswith("WARNING: Brake cleaner is flammable")
    assert steps[1] == "1. Spray the brake disc with cleaner."
    assert steps[2] == "1.1. Wipe the disc with a clean cloth."
    # An inline caution comes before its step, never after.
    assert steps[3].startswith("CAUTION: Over-torque")
    assert steps[4] == "2. Torque the caliper bolts to 6 Nm."
    assert "Test the brake before riding" in blocks["Requirements after job completion"]


def test_description_keeps_heading_path():
    blocks = extract_from_s1000d(_dm(DESCRIPTION, info="040", title="Description"))
    sections = [b["section"] for b in blocks]
    assert "Brake system - Description > Brake system" in sections
    assert "Brake system - Description > Brake system > Rear brake" in sections
    rear = next(b for b in blocks if b["section"].endswith("Rear brake"))
    assert "left chainstay" in rear["text"]
    # A child paragraph is not duplicated into its parent's block.
    parent = next(b for b in blocks if b["section"].endswith("> Brake system"))
    assert "left chainstay" not in parent["text"]


def test_fault_isolation_keeps_question_and_branches():
    blocks = extract_from_s1000d(_dm(FAULT, info="421", title="Fault isolation"))
    assert len(blocks) == 1
    text = blocks[0]["text"]
    assert "Rear brake squeals under load" in blocks[0]["section"]
    assert "[stp-0001] Inspect the rear disc for contamination. Is the disc contaminated?" in text
    assert "Yes -> end-0001" in text and "No -> stp-0002" in text
    assert "[end-0001] Clean the disc" in text


def test_classified_module_is_refused_by_default():
    data = _dm(PROCEDURE, sec="02")
    assert extract_from_s1000d(data) == []
    assert extract_from_s1000d(data, allow_classified=True)


def test_not_a_data_module_returns_empty():
    assert extract_from_s1000d(b"<pm><content/></pm>") == []
    assert extract_from_s1000d(b"not xml at all") == []


def test_entities_are_not_expanded():
    bomb = b"""<?xml version="1.0"?>
<!DOCTYPE dmodule [
 <!ENTITY a "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa">
 <!ENTITY b "&a;&a;&a;&a;&a;&a;&a;&a;&a;&a;&a;&a;&a;&a;&a;&a;&a;&a;&a;&a;">
 <!ENTITY c "&b;&b;&b;&b;&b;&b;&b;&b;&b;&b;&b;&b;&b;&b;&b;&b;&b;&b;&b;&b;">
 <!ENTITY secret SYSTEM "file:///etc/passwd">
]>
<dmodule><identAndStatusSection/><content><description>
<levelledPara><title>T</title><para>x &c; &secret; y padding padding padding</para></levelledPara>
</description></content></dmodule>"""
    blocks = extract_from_s1000d(bomb)
    joined = " ".join(b["text"] for b in blocks)
    assert "root:" not in joined
    assert "a" * 200 not in joined
