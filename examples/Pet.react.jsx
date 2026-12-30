// React 18+. Copy dist/ to public/pets-kit/ (assets) and the two .js files
// and pet-animations.css to src/pets/ (code), then:  <Pet id="teddy" autonomous />
import { useEffect, useRef } from "react";
import { PetController, loadPets } from "./pets/pet-controller.js";
import "./pets/pet-animations.css";

export default function Pet({ id, size = 120, autonomous = false, manifest = "/pets-kit/pets.json", onReady }) {
  const ref = useRef(null);
  const controller = useRef(null);
  const latestOnReady = useRef(onReady);
  useEffect(() => { latestOnReady.current = onReady; });

  // One controller per mount. Safe under StrictMode: destroy() undoes it all.
  useEffect(() => {
    const pet = new PetController(ref.current);
    controller.current = pet;
    return () => pet.destroy();
  }, []);

  useEffect(() => {
    let current = true;
    loadPets(manifest)
      .then(async (pets) => {
        const entry = pets.find((pet) => pet.id === id);
        if (!entry) throw new Error(`No pet "${id}" in ${manifest}`);
        const pet = controller.current;
        if (current && (await pet.setPet(entry))) latestOnReady.current?.(pet);
      })
      .catch((error) => current && console.error(error));
    return () => { current = false; };
  }, [id, manifest]);

  useEffect(() => controller.current.setSize(size), [size]);

  useEffect(() => {
    if (autonomous) controller.current.autonomous.start();
    else controller.current.autonomous.stop();
  }, [autonomous]);

  // The controller fills this element; React must not render children into it.
  return <div ref={ref} className="pet" />;
}
