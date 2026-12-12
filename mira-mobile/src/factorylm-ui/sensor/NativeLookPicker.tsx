import { useState } from "react";
import { canPickNatively, capturePhoto, pickPhoto } from "../../lib/native-pick";

/** Canonical native LOOK picker adapter (B13 F2): owns the native Camera and
 *  Photo library actions outside the frozen SensorSheet screen and hands the
 *  chosen photo to the existing LOOK upload capability. */
export function NativeLookPicker({ onPhoto }: { onPhoto: (photo: File) => void }) {
  const [picking, setPicking] = useState(false);
  if (!canPickNatively()) return null;

  const runPicker = async (pick: typeof pickPhoto) => {
    setPicking(true);
    try {
      const photo = await pick("look.jpg");
      if (photo) onPhoto(photo);
    } finally {
      setPicking(false);
    }
  };

  return (
    <>
      <button
        type="button"
        className="sheet-option"
        disabled={picking}
        onClick={() => void runPicker(capturePhoto)}
      >
        Camera
      </button>
      <button
        type="button"
        className="sheet-option"
        disabled={picking}
        onClick={() => void runPicker(pickPhoto)}
      >
        Photo library
      </button>
    </>
  );
}
