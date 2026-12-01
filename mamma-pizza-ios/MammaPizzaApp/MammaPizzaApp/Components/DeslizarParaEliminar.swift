import SwiftUI

/// Desliza la fila hacia la derecha para pedir su eliminación.
/// Pensado para filas dentro de un `ScrollView`/`VStack` (en un `List` usa `.swipeActions`).
///
/// - `onEliminar` se llama al soltar pasado el umbral. Aquí debes mostrar tu confirmación;
///   la fila regresa sola a su lugar, y si el usuario confirma, quitas el item con `withAnimation`.
struct DeslizarParaEliminar<Contenido: View>: View {
    var radio: CGFloat = 14
    var umbral: CGFloat = 90
    let onEliminar: () -> Void
    @ViewBuilder var contenido: Contenido

    @State private var desplazamiento: CGFloat = 0
    @State private var arrastrando = false

    private var pasoUmbral: Bool { desplazamiento >= umbral }
    private var progreso: CGFloat { min(desplazamiento / umbral, 1) }

    var body: some View {
        ZStack(alignment: .leading) {
            fondoEliminar
            contenido
                .offset(x: desplazamiento)
        }
        .clipShape(RoundedRectangle(cornerRadius: radio, style: .continuous))
        .simultaneousGesture(
            DragGesture(minimumDistance: 15)
                .onChanged { v in
                    // Solo gestos claramente horizontales hacia la derecha, para no pelear con el scroll
                    if !arrastrando {
                        guard v.translation.width > 0,
                              abs(v.translation.width) > abs(v.translation.height) * 1.5 else { return }
                        arrastrando = true
                    }
                    let x = max(0, v.translation.width)
                    // Resistencia suave después del umbral
                    desplazamiento = x <= umbral ? x : umbral + (x - umbral) * 0.35
                }
                .onEnded { _ in
                    let confirmar = arrastrando && pasoUmbral
                    arrastrando = false
                    withAnimation(.snappy(duration: 0.28)) { desplazamiento = 0 }
                    if confirmar { onEliminar() }
                }
        )
        .sensoryFeedback(.impact(weight: .light), trigger: pasoUmbral)
        .accessibilityAction(named: "Eliminar") { onEliminar() }
    }

    private var fondoEliminar: some View {
        HStack(spacing: 8) {
            Image(systemName: "trash.fill")
                .font(.title3.weight(.semibold))
                .scaleEffect(pasoUmbral ? 1.15 : 1)
            Text("Eliminar")
                .font(.subheadline.weight(.semibold))
        }
        .foregroundStyle(.white)
        .padding(.leading, 22)
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .leading)
        .background(AppColors.danger)
        .opacity(desplazamiento > 0 ? 0.35 + 0.65 * progreso : 0)
        .animation(.snappy(duration: 0.15), value: pasoUmbral)
        .accessibilityHidden(true)
    }
}
