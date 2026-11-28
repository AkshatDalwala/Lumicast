// A seamless light photo studio drawn in CSS (no image): a back wall with a soft glow behind the piece and a
// slightly darker floor below the horizon. Colours are matched to the reference studio photo. It sits behind the 3D model, which renders on a transparent background.
export function Room() {
  return (
    <div className="room" aria-hidden="true">
      <i className="room-wall" />
      <i className="room-floor" />
    </div>
  );
}
