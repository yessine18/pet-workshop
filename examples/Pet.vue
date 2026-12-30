<!-- Vue 3. Copy dist/ to public/pets-kit/ (assets) and the two .js files
     and pet-animations.css to src/pets/ (code), then:  <Pet id="teddy" autonomous /> -->
<script setup>
import { onBeforeUnmount, onMounted, ref, watch } from "vue";
import { PetController, loadPets } from "./pets/pet-controller.js";
import "./pets/pet-animations.css";

const props = defineProps({
  id: { type: String, required: true },
  size: { type: Number, default: 120 },
  autonomous: Boolean,
  manifest: { type: String, default: "/pets-kit/pets.json" },
});
const emit = defineEmits(["ready"]);

const element = ref(null);
let pet = null; // deliberately not reactive: a proxy would break private fields

async function show() {
  try {
    const entry = (await loadPets(props.manifest)).find(({ id }) => id === props.id);
    if (!entry) throw new Error(`No pet "${props.id}" in ${props.manifest}`);
    if (pet && (await pet.setPet(entry))) emit("ready", pet);
  } catch (error) {
    console.error(error);
  }
}

onMounted(() => {
  pet = new PetController(element.value, { size: props.size, autonomous: props.autonomous });
  show();
});
onBeforeUnmount(() => {
  pet?.destroy();
  pet = null;
});
watch(() => props.id, show);
watch(() => props.size, (size) => pet?.setSize(size));
watch(() => props.autonomous, (on) => (on ? pet?.autonomous.start() : pet?.autonomous.stop()));
</script>

<template>
  <div ref="element" class="pet"></div>
</template>
