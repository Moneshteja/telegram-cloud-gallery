export default function Spinner({ small = false }: { small?: boolean }) {
  return <span className={small ? "spinner spinner-sm" : "spinner"} aria-hidden />;
}
