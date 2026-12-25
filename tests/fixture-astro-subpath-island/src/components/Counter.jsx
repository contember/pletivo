import { useState } from "react";
import { format } from "#components/format.js";
import "#components/Counter.css";
import "#counter-theme";

export function Counter({ start }) {
  const [count, setCount] = useState(start);
  return (
    <button className="counter" onClick={() => setCount(count + 1)}>
      {format(count)}
    </button>
  );
}
