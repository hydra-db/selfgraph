namespace Shop.Renderers.Html
{
    using Shop.Helpers.Text;

    public class LinkRenderer
    {
        public string Render(string url) => Escaper.Escape(url);
    }
}
