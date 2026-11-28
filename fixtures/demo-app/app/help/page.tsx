export default function Help() {
  return (
    <>
      <h1>Help</h1>
      <ul>
        <li><a href="/forgot-password">I forgot my password</a></li>
        <li><a href="/team">Inviting teammates</a></li>
        {/* PLANTED BUG dead_link: this guide does not exist. */}
        <li><a href="/help/getting-started-guide">Getting started guide</a></li>
      </ul>
    </>
  );
}
