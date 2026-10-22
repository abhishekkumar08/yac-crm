import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { Alert, Button, Checkbox, Fieldset, Input, List, ListRow, Modal, RadioGroup, Select, TextLink, useNotifications } from "@kasumi/ui";
import { api, qs } from "@/api.js";
import { COPY } from "@/copy.js";
import LookupInput from "@/records/LookupInput.jsx";

const ACCOUNT_FIELD = { name: "account", label: COPY.CONVERT.ACCOUNT, referenceTo: "account", type: "lookup" };

export default function ConvertLeadModal({ lead, open, onClose }) {
  const { notify } = useNotifications();
  const [mode, setMode] = useState("new");
  const [accountName, setAccountName] = useState("");
  const [account, setAccount] = useState({ id: null, name: null });
  const [matches, setMatches] = useState([]);
  const [oppName, setOppName] = useState("");
  const [noOpp, setNoOpp] = useState(false);
  const [users, setUsers] = useState([]);
  const [ownerId, setOwnerId] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const [result, setResult] = useState(null);

  useEffect(() => {
    if (!open) return;
    setMode("new"); setAccountName(lead.company ?? ""); setAccount({ id: null, name: null }); setOppName(`${lead.company ?? lead.name}-`);
    setNoOpp(false); setOwnerId(lead.ownerId); setError(null); setResult(null);
    api("/users").then(setUsers, (err) => notify(err.message, "error"));
    api(`/lookup${qs({ objects: "account", q: lead.company ?? "" })}`).then(setMatches, () => setMatches([]));
  }, [open, lead, notify]);

  const convert = () => {
    setBusy(true);
    setError(null);
    const body = { createOpportunity: !noOpp, opportunityName: oppName, ownerId,
      ...(mode === "existing" ? { accountId: account.id } : { accountName }) };
    api(`/leads/${lead.id}/convert`, { method: "POST", body }).then(
      (res) => { setBusy(false); setResult(res); notify(COPY.CONVERT.DONE, "success"); },
      (err) => { setBusy(false); setError(err.fields ? Object.values(err.fields).join(" ") : err.message); },
    );
  };

  const close = () => onClose(Boolean(result));
  const footer = result
    ? <div className="flex justify-end"><Button onClick={close}>{COPY.COMMON.CLOSE}</Button></div>
    : (
      <div className="flex justify-end gap-2">
        <Button variant="secondary" onClick={() => onClose(false)} disabled={busy}>{COPY.COMMON.CANCEL}</Button>
        <Button onClick={convert} loading={busy} disabled={mode === "existing" ? !account.id : !accountName.trim()}>{COPY.CONVERT.SUBMIT}</Button>
      </div>
    );

  return (
    <Modal open={open} onClose={busy ? undefined : close} title={COPY.CONVERT.TITLE} size="lg" footer={footer}>
      {result ? (
        <div className="flex flex-col gap-3">
          <Alert tone="success">{COPY.CONVERT.DONE}</Alert>
          <List>
            <ListRow title={<TextLink as={Link} to={`/r/account/${result.accountId}`} onClick={close}>{COPY.CONVERT.ACCOUNT}</TextLink>} />
            <ListRow title={<TextLink as={Link} to={`/r/contact/${result.contactId}`} onClick={close}>{COPY.CONVERT.CONTACT}</TextLink>} />
            {result.opportunityId && <ListRow title={<TextLink as={Link} to={`/r/opportunity/${result.opportunityId}`} onClick={close}>{COPY.CONVERT.OPPORTUNITY}</TextLink>} />}
          </List>
        </div>
      ) : (
        <div className="flex flex-col gap-5">
          {error && <Alert tone="error">{error}</Alert>}
          <Fieldset legend={COPY.CONVERT.ACCOUNT} variant="card"
            description={mode === "new" && matches.length ? COPY.CONVERT.MATCHES(matches.length) : undefined}>
            <RadioGroup name="account-mode" orientation="horizontal" value={mode} onChange={setMode}
              options={[{ value: "new", label: COPY.CONVERT.NEW_ACCOUNT }, { value: "existing", label: COPY.CONVERT.EXISTING_ACCOUNT }]} />
            <div className="mt-3">
              {mode === "new"
                ? <Input label={COPY.CONVERT.ACCOUNT_NAME} value={accountName} onChange={(e) => setAccountName(e.target.value)} required />
                : <LookupInput field={ACCOUNT_FIELD} label={COPY.CONVERT.ACCOUNT} value={account.id} name={account.name}
                  onChange={(id, name) => setAccount({ id, name })} />}
            </div>
            {mode === "new" && matches.length > 0 && (
              <div className="mt-2 flex flex-wrap gap-2">
                {matches.slice(0, 5).map((m) => (
                  <Button key={m.id} size="xs" variant="secondary" onClick={() => { setMode("existing"); setAccount({ id: m.id, name: m.name }); }}>{m.name}</Button>
                ))}
              </div>
            )}
          </Fieldset>
          <Fieldset legend={COPY.CONVERT.CONTACT} variant="card" description={COPY.CONVERT.CONTACT_HINT(lead.name)} />
          <Fieldset legend={COPY.CONVERT.OPPORTUNITY} variant="card">
            <Input label={COPY.CONVERT.OPP_NAME} value={oppName} onChange={(e) => setOppName(e.target.value)} disabled={noOpp} />
            <div className="mt-2"><Checkbox label={COPY.CONVERT.NO_OPP} checked={noOpp} onChange={(e) => setNoOpp(e.target.checked)} /></div>
          </Fieldset>
          <Select label={COPY.CONVERT.OWNER} value={ownerId} onChange={(e) => setOwnerId(e.target.value)}>
            {users.map((u) => <option key={u.id} value={u.id}>{u.name}</option>)}
          </Select>
        </div>
      )}
    </Modal>
  );
}
