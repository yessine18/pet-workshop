// Next.js App Router. Setup is the same as for React: Pet.react.jsx saved as
// Pet.jsx next to pets/, and dist/ copied to public/pets-kit/.
//
// This wrapper is the client boundary; the pet itself starts in an effect, so
// it renders fine on the server. Use it from any server component:
//
//   <PetStrip id="teddy" />
"use client";

import Pet from "./Pet.jsx";

export default function PetStrip({ id }) {
  return (
    <div
      className="pet-stage"
      style={{ position: "fixed", inset: "auto 0 0", height: 160, pointerEvents: "none" }}
    >
      <Pet id={id} autonomous />
    </div>
  );
}
