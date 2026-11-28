import React from "react";

/** A button. */
export function Button(props: { label: string }) {
  return <button onClick={() => track(props.label)}>{props.label}</button>;
}

export const Card = () => <div>{render()}</div>;
